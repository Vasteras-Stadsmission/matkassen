#!/bin/bash

# Runs scripts/backup-restore.sh against a throwaway PostgreSQL of the version
# in docker-compose.yml, with the real backup image. Needs only Docker:
#
#   docker build -f Dockerfile.db-backup -t matkassen-db-backup:ci .
#   ./__tests__/scripts/backup-restore.postgres.sh matkassen-db-backup:ci

set -euo pipefail

BACKUP_IMAGE=${1:?Usage: $0 <db-backup image>}
cd "$(dirname "$0")/../.."
DB_IMAGE=$(sed -n 's/^ *image: \(postgres:.*\)$/\1/p' docker-compose.yml)
RUN="matkassen-restore-test-$$-$RANDOM"
BIN=$(mktemp -d)
FAILURES=0

cleanup() {
    docker rm -fv "$RUN-db" "$RUN-backup" >/dev/null 2>&1 || true
    docker network rm "$RUN" >/dev/null 2>&1 || true
    rm -rf "$BIN"
}
trap cleanup EXIT

docker network create --internal "$RUN" >/dev/null
docker run -d --name "$RUN-db" --network "$RUN" --network-alias db --tmpfs /var/lib/postgresql \
    -e POSTGRES_USER=pgadmin -e POSTGRES_PASSWORD=test -e POSTGRES_DB=matkassen "$DB_IMAGE" >/dev/null
# An rclone alias to a local directory stands in for Swift.
docker run -d --name "$RUN-backup" --network "$RUN" --read-only \
    --tmpfs /tmp:noexec,nosuid --tmpfs /swift:uid=1001 \
    -e POSTGRES_USER=pgadmin -e POSTGRES_PASSWORD=test -e POSTGRES_DB=matkassen -e POSTGRES_HOST=db \
    -e DB_BACKUP_PASSPHRASE=test -e GNUPGHOME=/tmp/.gnupg -e SWIFT_CONTAINER=backups \
    -e RCLONE_CONFIG_ELASTX_TYPE=alias -e RCLONE_CONFIG_ELASTX_REMOTE=/swift \
    --entrypoint sleep "$BACKUP_IMAGE" infinity >/dev/null

# The restore script reaches the backup container through docker compose; send
# its exec to the throwaway container instead.
cat >"$BIN/docker" <<SHIM
#!/bin/bash
[ "\$2" != "version" ] || exit 0
while [ "\$1" != "exec" ]; do shift; done
shift
args=()
for arg in "\$@"; do
    [ "\$arg" != "db-backup" ] || arg="$RUN-backup"
    args+=("\$arg")
done
exec "$(command -v docker)" exec "\${args[@]}"
SHIM
chmod +x "$BIN/docker"

sql() {
    local database=$1
    shift
    docker exec -i "$RUN-db" psql -X -q -At -v ON_ERROR_STOP=1 -U pgadmin -d "$database" "$@"
}

# Applies the migrations numbered $2 to $3. The test stops at a fixed one, so
# that a later migration cannot break its fixtures.
migrate() {
    local file number
    for file in migrations/0*.sql; do
        number=$(basename "$file" | cut -c1-4)
        if [ "$((10#$number))" -ge "$2" ] && [ "$((10#$number))" -le "$3" ]; then
            cat "$file"
            echo
        fi
    done | sql "$1" 2>&1 | { grep -v NOTICE || true; }
}

# Backs up database $1 as $2.dump.gpg, through the same pipeline as backup-db.sh.
# Written to a file, pg_dump would add a second table of contents, and cutting
# that off loses nothing.
backup() {
    docker exec -e PGPASSWORD=test -e DATABASE="$1" -e NAME="$2" "$RUN-backup" bash -c '
        set -euo pipefail
        mkdir -p /swift/backups/backups
        pg_dump -h db -U pgadmin -d "$DATABASE" --format=custom --compress=9 --no-owner --no-privileges \
            | gpg --symmetric --cipher-algo AES256 --batch --passphrase test --pinentry-mode loopback \
                --output "/swift/backups/backups/$NAME.dump.gpg"
    ' 2>/dev/null
}

restore() {
    echo y | PATH="$BIN:$PATH" ENV_NAME=production POSTGRES_DB="$1" \
        ./scripts/backup-restore.sh "$2" 2>&1 | sed 's/^/    /'
}

# \restrict carries a random key in every dump.
fingerprint() {
    docker exec "$RUN-db" pg_dump -U pgadmin "$1" | grep -v '^\\\(un\)\{0,1\}restrict' | cksum
}

check() {
    if [ "$2" = "$3" ]; then
        echo "ok   - $1"
    else
        echo "FAIL - $1: expected '$3', got '$2'"
        FAILURES=$((FAILURES + 1))
    fi
}

for attempt in $(seq 1 60); do
    docker exec "$RUN-db" pg_isready -q -h 127.0.0.1 -U pgadmin && break
    [ "$attempt" -lt 60 ] || { echo "PostgreSQL did not start"; exit 1; }
    sleep 0.5
done

# --- A backup from before migration 0061, and a database that moved on ---

sql matkassen <<'SQL'
CREATE ROLE reader LOGIN;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO reader;
CREATE SCHEMA drizzle;
CREATE TYPE any_range AS RANGE (subtype = integer);
CREATE TYPE any_pair AS (a integer, b integer);
CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint);
SQL
migrate matkassen 0 60
sql matkassen <<'SQL'
INSERT INTO users (id, github_username) VALUES ('user', 'user');
INSERT INTO pickup_locations (id, name, postal_code, street_address) VALUES ('location', 'Before', '72211', 'Street 1');
INSERT INTO households (id, first_name, last_name, phone_number, locale, responsible_user_id)
VALUES ('household', 'Test', 'Before', '+46700000001', 'sv', 'user');
INSERT INTO food_parcels (id, household_id, pickup_location_id, pickup_date_time_earliest, pickup_date_time_latest)
VALUES ('parcel', 'household', 'location', now() + interval '1 day', now() + interval '25 hours');
INSERT INTO outgoing_sms (id, intent, parcel_id, household_id, to_e164, text, status, idempotency_key)
VALUES ('waiting', 'enrolment', NULL, 'household', '+46700000001', 'x', 'queued', 'waiting'),
       ('interrupted', 'pickup_updated', 'parcel', 'household', '+46700000001', 'x', 'sending', 'same-message'),
       ('confirmed', 'enrolment', NULL, 'household', '+46700000001', 'x', 'sent', 'confirmed');
SQL
backup matkassen older
backup postgres empty
docker exec "$RUN-backup" bash -c '
    set -euo pipefail
    cd /swift/backups/backups
    gpg --decrypt --batch --passphrase test --pinentry-mode loopback --output /tmp/dump older.dump.gpg
    head -c "$(($(wc -c </tmp/dump) * 9 / 10))" /tmp/dump \
        | gpg --symmetric --batch --passphrase test --pinentry-mode loopback --output truncated.dump.gpg
    head -c "$(($(wc -c <older.dump.gpg) - 10))" older.dump.gpg >damaged.dump.gpg
' 2>/dev/null

migrate matkassen 61 62
sql matkassen <<'SQL'
CREATE TYPE newer_type AS ENUM ('x');
CREATE TABLE newer_table (id integer GENERATED ALWAYS AS IDENTITY, a integer, b integer);
CREATE STATISTICS newer_statistics ON a, b FROM newer_table;
CREATE VIEW newer_view AS SELECT count(*) FROM households;
ALTER TYPE sms_intent ADD VALUE 'newer_intent';
INSERT INTO pickup_location_daily_limits (pickup_location_id, date, max_parcels) VALUES ('location', '2030-01-01', 5);
UPDATE pickup_locations SET name = 'After' WHERE id = 'location';
INSERT INTO households (id, first_name, last_name, phone_number, locale, responsible_user_id)
VALUES ('newer-household', 'Test', 'After', '+46700000002', 'sv', 'user');
INSERT INTO food_parcels (id, household_id, pickup_location_id, pickup_date_time_earliest, pickup_date_time_latest)
VALUES ('newer-parcel', 'household', 'location', now() + interval '2 days', now() + interval '49 hours');
UPDATE outgoing_sms SET status = 'sent', sent_at = now() WHERE id = 'waiting';
-- As after an earlier restore of a backup taken while this one was being sent.
UPDATE outgoing_sms SET status = 'sending' WHERE id = 'confirmed';
DELETE FROM outgoing_sms WHERE id = 'interrupted';
INSERT INTO outgoing_sms (id, intent, parcel_id, household_id, to_e164, text, status, idempotency_key)
VALUES ('resent', 'pickup_updated', 'parcel', 'household', '+46700000001', 'x', 'sent', 'same-message'),
       ('reminder', 'pickup_reminder', 'parcel', 'household', '+46700000001', 'x', 'sent', 'pickup_reminder|parcel'),
       ('newer-parcel-sms', 'pickup_reminder', 'newer-parcel', 'household', '+46700000001', 'x', 'sent', 'pickup_reminder|newer-parcel'),
       ('unsent', 'pickup_cancelled', 'parcel', 'household', '+46700000001', 'x', 'queued', 'unsent'),
       ('newer-intent-sms', 'newer_intent', NULL, 'household', '+46700000001', 'x', 'sent', 'newer-intent'),
       ('newer-household-sms', 'enrolment', NULL, 'newer-household', '+46700000002', 'x', 'sent', 'newer-household');
SQL
for copy in broken no_log; do
    sql postgres -c "CREATE DATABASE $copy TEMPLATE matkassen"
done
sql postgres -c "CREATE DATABASE new_server"
sql no_log -c "DROP TABLE outgoing_sms"

echo "# A restore that fails leaves the database as it was"
before=$(fingerprint broken)
for file in truncated damaged empty; do
    status=0
    restore broken "$file.dump.gpg" || status=$?
    check "$file: the restore reports failure" "$((status != 0))" 1
    check "$file: schema and data are unchanged" "$(fingerprint broken)" "$before"
done

echo "# Restoring a backup older than the newest migrations"
backup matkassen newer
status=0
output=$(restore matkassen older.dump.gpg) || status=$?
echo "$output"
check "the restore succeeds" "$status" 0
check "data is from the backup" "$(sql matkassen -c "SELECT name FROM pickup_locations WHERE id = 'location'")" "Before"
check "newer tables and types are gone" \
    "$(sql matkassen -c "SELECT to_regclass('public.pickup_location_daily_limits') IS NULL AND to_regclass('public.newer_view') IS NULL AND to_regtype('public.newer_type') IS NULL")" t
check "the reading role keeps its access" \
    "$(sql matkassen -c "SELECT has_table_privilege('reader', 'public.households', 'SELECT')")" t
check "the SMS log holds what was sent since, not what was unsent" \
    "$(sql matkassen -c "SELECT id, status, parcel_id FROM outgoing_sms ORDER BY id" | tr '\n' ' ')" \
    "confirmed|sent| newer-parcel-sms|sent| reminder|sent|parcel resent|sent|parcel waiting|sent| "
check "a message the older schema cannot hold is reported" \
    "$(echo "$output" | grep -c 'WARNING:  SMS log: 1 sent messages could not be kept')" 1
status=0
migrate matkassen 61 62 || status=$?
check "the newer migrations apply" \
    "$status $(sql matkassen -c "SELECT to_regclass('public.pickup_location_daily_limits') IS NOT NULL")" "0 t"

echo "# Going back to the newer backup"
status=0
restore matkassen newer.dump.gpg || status=$?
check "the restore succeeds" "$status" 0
check "data is from the newer backup" "$(sql matkassen -c "SELECT name FROM pickup_locations WHERE id = 'location'")" "After"
check "SMS belong to their parcels again" \
    "$(sql matkassen -c "SELECT parcel_id FROM outgoing_sms WHERE id = 'newer-parcel-sms'")" "newer-parcel"

echo "# Restoring without an SMS log to carry over"
status=0
restore new_server empty.dump.gpg || status=$?
check "new_server: a backup without our tables is refused" "$((status != 0))" 1
for database in new_server no_log; do
    status=0
    restore "$database" older.dump.gpg || status=$?
    check "$database: the restore succeeds" "$status" 0
    check "$database: the SMS log is the backup's" \
        "$(sql "$database" -c "SELECT id, status FROM outgoing_sms ORDER BY id" | tr '\n' ' ')" "confirmed|sent interrupted|sending waiting|queued "
done

echo ""
[ "$FAILURES" -eq 0 ] || { echo "$FAILURES checks failed"; exit 1; }
echo "All checks passed"
