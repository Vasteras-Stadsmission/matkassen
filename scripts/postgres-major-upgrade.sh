#!/bin/bash

# Moves the running database to the PostgreSQL major version docker-compose.yml
# specifies, by dump and restore into the db service's new volume. Nothing
# changes the old volume's data, so going back means starting the old image on
# it again. .github/workflows/postgres_major_upgrade.yml runs it on staging and,
# after approval, on production. See "PostgreSQL Major Upgrades" in
# docs/deployment-guide.md.
#
# It refuses before any downtime unless the new major is higher, the new
# volume is unused and empty, and nothing would be left behind. Web and the
# backup service stay stopped from the dump until the copy is checked, so
# nothing writes to either cluster in between. A failure before web starts on
# the new major goes back to the old one on its own: nothing has written to the
# new cluster yet, and a deploy or reboot must not start web on a partial copy.
# Run again on a host already on the new major, it only checks that host.

set -Eeuo pipefail

APP_DIR="/home/ubuntu/matkassen"
LOCK_FILE="/tmp/matkassen-deploy.lock"
# Outside /tmp, so the go-back command it holds survives a reboot.
RUN_LOG="/var/tmp/matkassen-postgres-major-upgrade.log"
# Serves the old volume to the new cluster's pg_dump during the copy.
OLD_CLUSTER="matkassen-postgres-old"

if [ "${1:-}" != "--detached" ]; then
    # Same lock as update.sh, so a deploy and a database update never overlap.
    exec 200>"$LOCK_FILE"
    flock -n 200 || { echo "❌ A deployment or database update is already in progress."; exit 1; }
    # The upgrade runs in its own session with its output in a file, so a
    # dropped SSH session or cancelled workflow cannot stop it halfway; it
    # keeps the lock through the inherited descriptor. This shell only follows.
    : >"$RUN_LOG"
    setsid --wait bash "$0" --detached >"$RUN_LOG" 2>&1 </dev/null &
    upgrade=$!
    tail -n +1 -f --pid="$upgrade" "$RUN_LOG"
    wait "$upgrade"
    exit
fi

STOPPED=0
WEB_STARTED=0
GO_BACK_COMMAND=""

fail() {
    echo "❌ $1"
    exit 1
}

cd "$APP_DIR"
# A deploy that starts after the workflow was cancelled checks out another
# commit before it waits for the lock; this run keeps the files it checked.
FROZEN=$(mktemp -d)
cp docker-compose.yml docker-compose.backup.yml "$FROZEN/"
COMPOSE=(sudo docker compose --project-directory "$APP_DIR" -f "$FROZEN/docker-compose.yml")

# Starts the old image on the old volume as the db service again.
restore_old_db() {
    sudo docker rm -f "$OLD_CLUSTER" >/dev/null 2>&1 || true
    printf 'services: {db: {image: "%s", volumes: !override ["%s:%s"]}}\nvolumes: {%s: {external: true}}\n' \
        "$ROLLBACK_IMAGE" "$OLD_VOLUME" "$OLD_MOUNT" "$OLD_VOLUME" \
        | "${COMPOSE[@]}" -f - up -d --no-deps --force-recreate --pull never \
            --wait --wait-timeout 240 --timeout 60 db
}

# Web gets its restart policy back first, since it was set to "no" for the
# downtime so that a reboot does not start it on a partial copy.
start_clients() {
    sudo docker update --restart=always "$WEB_CONTAINER" >/dev/null \
        && "${COMPOSE[@]}" start web \
        && { [ "${#BACKUP_COMPOSE[@]}" -eq 0 ] || "${BACKUP_COMPOSE[@]}" start db-backup; }
}

on_exit() {
    local rc=$?
    [ "$rc" -ne 0 ] && [ "$STOPPED" -eq 1 ] || return 0
    echo ""
    "${COMPOSE[@]}" ps -a db web || true
    "${COMPOSE[@]}" logs --tail 50 db || true
    echo ""
    if [ "$WEB_STARTED" -eq 1 ]; then
        echo "❌ Web runs on PostgreSQL $TARGET_MAJOR but did not report healthy. It may have written there, so nothing was rolled back."
        echo "To go back to PostgreSQL $DATA_MAJOR, losing what web wrote since, run in $APP_DIR:"
        echo "  $GO_BACK_COMMAND"
        return 0
    fi
    echo "❌ The upgrade failed before web used PostgreSQL $TARGET_MAJOR. Going back to PostgreSQL $DATA_MAJOR on $OLD_VOLUME..."
    if ! restore_old_db; then
        # No db container is safer than a partial copy that a deploy would
        # start web on; web keeps the "no" restart policy.
        "${COMPOSE[@]}" rm -sf db || true
        echo "❌ Going back failed; PostgreSQL and web are stopped. Once the cause is fixed, run in $APP_DIR:"
        echo "  $GO_BACK_COMMAND"
        return 0
    fi
    start_clients || echo "❌ PostgreSQL $DATA_MAJOR runs again, but web or the backup service did not start; start them by hand."
    echo "PostgreSQL $DATA_MAJOR serves $OLD_VOLUME again. $NEW_VOLUME holds the partial copy; check it and remove it before the next attempt."
    echo "docker-compose.yml still names $TARGET_IMAGE: revert that change unless the next attempt follows soon, since recreating db from it starts web on $NEW_VOLUME."
}
trap on_exit EXIT

# Runs a shell snippet in the db container, where the container's own
# credentials are; the single-quoted variables expand inside the container.
db_shell() {
    local script=$1
    shift
    "${COMPOSE[@]}" exec -T db bash -c "$script" _ "$@"
}

# Runs SQL against the application database of the db container's own cluster,
# or of the cluster at host $1.
# shellcheck disable=SC2016
cluster_sql() {
    timeout 60 "${COMPOSE[@]}" exec -T db bash -c \
        'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -v ON_ERROR_STOP=1 ${1:+-h "$1"} -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$2"' \
        _ "$1" "$2"
}

image_env() {
    sudo docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" | sed -n "s/^$2=//p"
}

# The single named volume of a container, as "name mountpoint".
container_volume() {
    sudo docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{.Destination}}{{println}}{{end}}{{end}}' "$1" | sed '/^$/d'
}

container_networks() {
    sudo docker inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{println}}{{end}}' "$1" | sed '/^$/d' | sort
}

# The db service's volumes and networks as docker-compose.yml defines them now,
# as "volume name mountpoint" and "network name" lines. The rendered
# configuration holds credentials, so only names and paths leave the filter.
configured_storage() {
    "${COMPOSE[@]}" config --format json db | python3 -c '
import json, sys
config = json.load(sys.stdin)
db = config["services"]["db"]
volumes, networks = config.get("volumes") or {}, config.get("networks") or {}
lines = []
for mount in db.get("volumes") or []:
    source = mount.get("source", "")
    if mount.get("type") == "volume":
        source = (volumes.get(source) or {}).get("name") or source
    lines.append("%s %s %s" % (mount.get("type"), source, mount.get("target")))
for network in db.get("networks") or {}:
    lines.append("network %s" % ((networks.get(network) or {}).get("name") or network))
print("\n".join(sorted(lines)))
'
}

web_is_healthy() {
    "${COMPOSE[@]}" exec -T web curl -fsS -o /dev/null --max-time 10 http://localhost:3000/api/health 2>/dev/null
}

take_backup() {
    "${BACKUP_COMPOSE[@]}" exec -T db-backup /usr/local/bin/backup-db.sh
}

# What must survive the copy: every table's row count, the schema objects,
# the roles and every grant. Run against each cluster; the outputs must be
# identical. Objects that belong to an extension are left out: the new major
# may ship a newer extension version. NOT NULL is compared per column because
# 18+ also lists it in pg_constraint. Grants are compared as sorted effective
# ACLs, since pg_dump writes nothing for an ACL equal to the default.
# shellcheck disable=SC2016
FINGERPRINT_SQL="
SELECT 'rows ' || n.nspname || '.' || c.relname || ' '
       || (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
UNION ALL
SELECT 'objects ' || kind || ' ' || count(*) FROM (
    SELECT 'relkind ' || c.relkind::text AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    UNION ALL SELECT 'constraint ' || contype::text FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.contype <> 'n'
    UNION ALL SELECT 'not null column' FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE a.attnotnull AND a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p')
    AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
    UNION ALL SELECT 'function' FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
) objects GROUP BY kind
UNION ALL
SELECT 'extension ' || extname FROM pg_extension
UNION ALL
SELECT 'role ' || rolname || ' ' || rolsuper || rolcreatedb || rolcanlogin || ' ' || coalesce(rolpassword LIKE 'SCRAM-SHA-256$%', false)
FROM pg_authid WHERE rolname !~ '^pg_'
UNION ALL
SELECT 'acl database ' || (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(coalesce(datacl, acldefault('d', datdba))) a)
FROM pg_database WHERE datname = current_database()
UNION ALL
SELECT 'acl schema ' || nspname || ' ' || (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(coalesce(nspacl, acldefault('n', nspowner))) a)
FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema') AND nspname !~ '^pg_'
UNION ALL
SELECT 'acl relation ' || n.nspname || '.' || c.relname || ' '
       || (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(coalesce(c.relacl, CASE WHEN c.relkind = 'S' THEN acldefault('s', c.relowner) ELSE acldefault('r', c.relowner) END)) a)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
UNION ALL
SELECT 'acl default ' || pg_get_userbyid(defaclrole) || ' ' || coalesce(defaclnamespace::regnamespace::text, '-') || ' ' || defaclobjtype::text
       || ' ' || (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(defaclacl) a)
FROM pg_default_acl
ORDER BY 1"

HOST_ENV_NAME=$(sed -n 's/^ENV_NAME="\{0,1\}\([a-z]*\)"\{0,1\}$/\1/p' .env)
case "$HOST_ENV_NAME" in
    staging | production) ;;
    *) fail "Could not read ENV_NAME from $APP_DIR/.env." ;;
esac
[ -z "${ENV_NAME:-}" ] || [ "$ENV_NAME" = "$HOST_ENV_NAME" ] || fail "This host is $HOST_ENV_NAME, not $ENV_NAME."
BACKUP_COMPOSE=()
if [ "$HOST_ENV_NAME" = "production" ]; then
    BACKUP_COMPOSE=("${COMPOSE[@]}" -f "$FROZEN/docker-compose.backup.yml" --profile backup)
fi

# --- Checks before any downtime ---

DB_CONTAINER=$("${COMPOSE[@]}" ps -q db)
[ -n "$DB_CONTAINER" ] || fail "PostgreSQL is not running."
[ "$(sudo docker inspect --format '{{.State.Health.Status}}' "$DB_CONTAINER")" = "healthy" ] \
    || fail "PostgreSQL is not healthy; fix that first."
WEB_CONTAINER=$("${COMPOSE[@]}" ps -q web)
if [ -z "$WEB_CONTAINER" ] || ! web_is_healthy; then
    fail "Web is not healthy; fix that first so the result can be checked."
fi
! sudo docker container inspect "$OLD_CLUSTER" >/dev/null 2>&1 \
    || fail "A container named $OLD_CLUSTER exists from an earlier run; remove it first."

RUNNING_IMAGE=$(sudo docker inspect --format '{{.Config.Image}}' "$DB_CONTAINER")
RUNNING_IMAGE_ID=$(sudo docker inspect --format '{{.Image}}' "$DB_CONTAINER")
# shellcheck disable=SC2016 # $PGDATA expands inside the container.
DATA_MAJOR=$(db_shell 'cat "$PGDATA/PG_VERSION"' | tr -d '[:space:]')
[[ "$DATA_MAJOR" =~ ^[0-9]+$ ]] || fail "Could not read the running data directory's major version."
# The old major's image under a tag of its own: image retention keeps it, and
# the minor image update's rollback tag cannot replace it.
ROLLBACK_IMAGE="matkassen-postgres-rollback:$DATA_MAJOR"
read -r OLD_VOLUME OLD_MOUNT <<<"$(container_volume "$DB_CONTAINER")"
[ -n "$OLD_VOLUME" ] && [ "$(container_volume "$DB_CONTAINER" | wc -l)" -eq 1 ] \
    || fail "PostgreSQL does not run on exactly one named volume."
TARGET_IMAGE=$("${COMPOSE[@]}" config --images db)
echo "$HOST_ENV_NAME: PostgreSQL $DATA_MAJOR runs $RUNNING_IMAGE on volume $OLD_VOLUME; docker-compose.yml specifies $TARGET_IMAGE."

CONFIGURED=$(configured_storage)
if [ "$(printf '%s\n' "$CONFIGURED" | grep -c '^volume ')" -ne 1 ] || printf '%s\n' "$CONFIGURED" | grep -q '^bind '; then
    fail "The db service in docker-compose.yml must have exactly one named volume and no bind mounts."
fi
read -r _ NEW_VOLUME NEW_MOUNT <<<"$(printf '%s\n' "$CONFIGURED" | grep '^volume ')"

echo "Pulling $TARGET_IMAGE (PostgreSQL keeps running)..."
timeout 900 "${COMPOSE[@]}" pull db
TARGET_MAJOR=$(image_env "$TARGET_IMAGE" PG_MAJOR)
[[ "$TARGET_MAJOR" =~ ^[0-9]+$ ]] || fail "Could not read the major version of $TARGET_IMAGE."

if [ "$NEW_VOLUME" = "$OLD_VOLUME" ]; then
    [ "$DATA_MAJOR" = "$TARGET_MAJOR" ] \
        || fail "docker-compose.yml keeps the db service on $OLD_VOLUME but names PostgreSQL $TARGET_MAJOR; a major upgrade restores into a new volume."
    if [ "$HOST_ENV_NAME" = "production" ]; then
        echo "Already on PostgreSQL $DATA_MAJOR; checking that backups work..."
        take_backup || fail "PostgreSQL $DATA_MAJOR runs on $NEW_VOLUME, but the backup failed."
    fi
    echo "✅ Already on PostgreSQL $DATA_MAJOR on $NEW_VOLUME, and web is healthy; nothing was changed."
    [ "$RUNNING_IMAGE" = "$TARGET_IMAGE" ] \
        || echo "PostgreSQL runs $RUNNING_IMAGE; the 'PostgreSQL image update' workflow applies $TARGET_IMAGE."
    exit 0
fi
[ "$TARGET_MAJOR" -gt "$DATA_MAJOR" ] \
    || fail "$TARGET_IMAGE is PostgreSQL $TARGET_MAJOR, not newer than $DATA_MAJOR."
# Routine deploys create the new volume, empty, as soon as docker-compose.yml
# names it.
if VOLUME_CHECK=$(sudo docker volume inspect "$NEW_VOLUME" 2>&1); then
    [ -z "$(sudo docker ps -aq --filter "volume=$NEW_VOLUME")" ] \
        || fail "Volume $NEW_VOLUME is in use by a container."
    LISTING=$(sudo docker run --rm --network none --entrypoint ls -v "$NEW_VOLUME:/volume" "$RUNNING_IMAGE_ID" -A /volume) \
        || fail "Could not list what volume $NEW_VOLUME holds."
    [ -z "$LISTING" ] \
        || fail "Volume $NEW_VOLUME is not empty, perhaps from an earlier attempt. Check what it holds and remove it first."
elif ! grep -qi "no such volume" <<<"$VOLUME_CHECK"; then
    fail "Could not check volume $NEW_VOLUME: $VOLUME_CHECK"
fi
[ "$(printf '%s\n' "$CONFIGURED" | sed -n 's/^network //p')" = "$(container_networks "$DB_CONTAINER")" ] \
    || fail "The db service would join other networks than the running container."
NETWORK=$(container_networks "$DB_CONTAINER" | head -n 1)

# Only roles and the application database are copied. Stop here rather than
# leave behind another database (a scratch database from a failed backup, say)
# or settings made with ALTER SYSTEM.
OTHER_DATABASES=$(cluster_sql "" "SELECT string_agg(datname, ' ') FROM pg_database WHERE datname NOT IN ('template0', 'template1', 'postgres', current_database())")
[ -z "$OTHER_DATABASES" ] || fail "The old cluster holds databases the upgrade would not copy: $OTHER_DATABASES"
ALTERED_SETTINGS=$(cluster_sql "" "SELECT string_agg(name, ' ') FROM pg_file_settings WHERE sourcefile LIKE '%postgresql.auto.conf'")
[ -z "$ALTERED_SETTINGS" ] || fail "The old cluster has ALTER SYSTEM settings the upgrade would not copy: $ALTERED_SETTINGS"

if [ "$HOST_ENV_NAME" = "production" ]; then
    # pg_dump refuses newer servers, and a deploy that failed early can leave
    # the previous backup image running.
    BACKUP_CLIENT_MAJOR=$("${BACKUP_COMPOSE[@]}" exec -T db-backup pg_dump --version | sed -n 's/^pg_dump (PostgreSQL) \([0-9]*\).*/\1/p') || true
    [ "${BACKUP_CLIENT_MAJOR:-0}" -ge "$TARGET_MAJOR" ] \
        || fail "The backup service runs pg_dump ${BACKUP_CLIENT_MAJOR:-?}, which cannot back up PostgreSQL $TARGET_MAJOR; deploy the release with the new backup image first."
fi
echo "✅ PostgreSQL $DATA_MAJOR -> $TARGET_MAJOR, from $OLD_VOLUME at $OLD_MOUNT to $NEW_VOLUME at $NEW_MOUNT."

if [ "$HOST_ENV_NAME" = "production" ]; then
    echo "Taking a fresh backup (encrypt, upload, restore-validate)..."
    take_backup || fail "The backup failed or did not validate; nothing was stopped."
fi

sudo docker tag "$RUNNING_IMAGE_ID" "$ROLLBACK_IMAGE"
GO_BACK_COMMAND="sudo docker rm -f $OLD_CLUSTER 2>/dev/null; printf 'services: {db: {image: \"$ROLLBACK_IMAGE\", volumes: !override [\"$OLD_VOLUME:$OLD_MOUNT\"]}}\nvolumes: {$OLD_VOLUME: {external: true}}\n' | flock $LOCK_FILE sudo docker compose -f docker-compose.yml -f - up -d --no-deps --force-recreate --pull never --wait --timeout 60 db && sudo docker update --restart=always $WEB_CONTAINER && sudo docker compose start web${BACKUP_COMPOSE[*]:+ && sudo docker compose -f docker-compose.yml -f docker-compose.backup.yml --profile backup start db-backup}"

# --- Downtime: web stays stopped until the copy is checked ---

echo "=== Stopping web; PostgreSQL $DATA_MAJOR stays on $OLD_VOLUME as the way back ==="
echo "If this run stops without going back by itself (a reboot, say), go back from $APP_DIR with:"
echo "  $GO_BACK_COMMAND"
STOPPED=1
sudo docker update --restart=no "$WEB_CONTAINER" >/dev/null
"${COMPOSE[@]}" stop --timeout 60 web
[ "${#BACKUP_COMPOSE[@]}" -eq 0 ] || "${BACKUP_COMPOSE[@]}" stop db-backup

"${COMPOSE[@]}" up -d --no-deps --force-recreate --pull never \
    --wait --wait-timeout 240 --timeout 60 db \
    || fail "PostgreSQL $TARGET_MAJOR did not become healthy on $NEW_VOLUME."
# Until the copy is checked, a reboot must not bring the new cluster up either.
NEW_DB_CONTAINER=$("${COMPOSE[@]}" ps -q db)
sudo docker update --restart=no "$NEW_DB_CONTAINER" >/dev/null
# The image's first start runs initdb behind a socket-only server, which the
# socket health check already reports as ready; TCP answers only once the
# real server runs.
# shellcheck disable=SC2016
for attempt in $(seq 1 30); do
    db_shell 'pg_isready -q -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' && break
    [ "$attempt" -lt 30 ] || fail "PostgreSQL $TARGET_MAJOR did not finish its first start."
    sleep 2
done

echo "Starting PostgreSQL $DATA_MAJOR on $OLD_VOLUME as $OLD_CLUSTER for the copy..."
sudo docker run -d --name "$OLD_CLUSTER" --network "$NETWORK" --stop-timeout 60 \
    -v "$OLD_VOLUME:$OLD_MOUNT" "$ROLLBACK_IMAGE" >/dev/null
# shellcheck disable=SC2016
for attempt in $(seq 1 30); do
    db_shell 'pg_isready -q -h "$1" -U "$POSTGRES_USER" -d "$POSTGRES_DB"' "$OLD_CLUSTER" && break
    [ "$attempt" -lt 30 ] || fail "PostgreSQL $DATA_MAJOR did not start on $OLD_VOLUME."
    sleep 2
done

# The new cluster's own pg_dump reads the old one, as the PostgreSQL docs
# advise for upgrades. Roles first (the bootstrap superuser already exists),
# then the database recreated from the dump with its settings and grants.
echo "Copying roles and database into PostgreSQL $TARGET_MAJOR..."
# shellcheck disable=SC2016
db_shell '
    set -euo pipefail
    export PGPASSWORD="$POSTGRES_PASSWORD"
    pg_dumpall -h "$1" -U "$POSTGRES_USER" --roles-only \
        | grep -v -x "CREATE ROLE $POSTGRES_USER;" \
        | psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres
    dropdb -U "$POSTGRES_USER" "$POSTGRES_DB"
    pg_dump -h "$1" -U "$POSTGRES_USER" --format=custom --create "$POSTGRES_DB" \
        | pg_restore -U "$POSTGRES_USER" -d postgres --create --exit-on-error
    vacuumdb -U "$POSTGRES_USER" -d "$POSTGRES_DB" --analyze-only --quiet
' "$OLD_CLUSTER"

OLD_FINGERPRINT=$(cluster_sql "$OLD_CLUSTER" "$FINGERPRINT_SQL")
NEW_FINGERPRINT=$(cluster_sql "" "$FINGERPRINT_SQL")
if [ "$NEW_FINGERPRINT" != "$OLD_FINGERPRINT" ]; then
    diff <(printf '%s\n' "$OLD_FINGERPRINT") <(printf '%s\n' "$NEW_FINGERPRINT") || true
    fail "The copy differs from the old cluster (diff above: < old, > new)."
fi
[ "$(cluster_sql "" 'SHOW server_version_num' | cut -c1-2)" = "$TARGET_MAJOR" ] \
    || fail "The db container does not run PostgreSQL $TARGET_MAJOR."
echo "✅ Row counts, schema objects, roles and grants match the old cluster."

sudo docker stop "$OLD_CLUSTER" >/dev/null
sudo docker rm "$OLD_CLUSTER" >/dev/null
sudo docker update --restart=always "$NEW_DB_CONTAINER" >/dev/null

echo "Starting web..."
WEB_STARTED=1
start_clients || fail "Web or the backup service did not start."
for attempt in $(seq 1 30); do
    web_is_healthy && break
    [ "$attempt" -lt 30 ] || fail "Web did not report a healthy database within 90 seconds."
    sleep 3
done
STOPPED=0
echo "✅ Web is back on PostgreSQL $TARGET_MAJOR."

if [ "$HOST_ENV_NAME" = "production" ]; then
    echo "Taking a backup of the new cluster (encrypt, upload, restore-validate)..."
    take_backup \
        || fail "PostgreSQL $TARGET_MAJOR serves the application, but its first backup failed; fix that before the 02:00 run, then run the workflow again to check."
fi

echo "✅ PostgreSQL $TARGET_MAJOR now runs on $NEW_VOLUME."
echo "The old volume $OLD_VOLUME is kept unchanged. Once the new cluster has run for a while, remove it with:"
echo "  sudo docker volume rm $OLD_VOLUME && sudo docker image rm $ROLLBACK_IMAGE"
