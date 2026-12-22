#!/bin/bash

# PostgreSQL encrypted backup recovery script
#
# Usage: ./scripts/backup-restore.sh <backup_filename>
#
# Filename must end in .dump.gpg (the format produced by backup-db.sh).
# The script downloads the encrypted backup from Swift to the backup
# container's tmpfs, then streams gpg --decrypt | pg_restore | psql so the
# decrypted dump never lands on disk. Everything runs in one transaction: a
# restore that fails leaves the database as it was.

set -euo pipefail

# Disable command echo to keep the passphrase out of any trace logs
set +x

COMPOSE_FILES="-f docker-compose.yml -f docker-compose.backup.yml"
COMPOSE_CMD="docker compose"
require_docker_compose() {
    if ! docker compose version >/dev/null 2>&1; then
        echo "Error: docker compose (v2) is required. Please install Docker Compose v2 and use 'docker compose', not 'docker-compose'."
        exit 1
    fi
}

ENV_NAME=${ENV_NAME:-}
require_prod() {
    if [ "${ENV_NAME}" != "production" ]; then
        echo "Refusing: restores allowed only in ENV_NAME=production (current: ${ENV_NAME:-unset})."
        echo "Tip: set ENV_NAME=production and ensure the 'backup' profile is enabled for the db-backup service."
        exit 1
    fi
}

if [ $# -ne 1 ]; then
    echo "Usage: $0 <backup_filename>"
    echo ""
    echo "Example: $0 matkassen_backup_20250830_020000.dump.gpg"
    echo ""
    echo "Available backups:"
    require_docker_compose
    # Single quotes: SWIFT_CONTAINER and SWIFT_PREFIX exist only inside the
    # db-backup container (from .env.backup), not in the host shell.
    $COMPOSE_CMD $COMPOSE_FILES --profile backup exec -T db-backup \
        sh -c 'rclone lsf "elastx:${SWIFT_CONTAINER}/${SWIFT_PREFIX:-backups}" --include "matkassen_backup_*.dump.gpg"' | tail -20 || true
    exit 1
fi

require_prod

BACKUP_FILENAME="$1"

# Reject any filename that isn't an encrypted backup. Older unencrypted
# .dump files in Swift are not supported — they predate this script.
if [[ "$BACKUP_FILENAME" != *.dump.gpg ]]; then
    echo "Error: filename must end in .dump.gpg (got: $BACKUP_FILENAME)"
    echo "Encrypted backups produced by backup-db.sh have the .dump.gpg extension."
    exit 1
fi

require_docker_compose

# Note: the outer shell does NOT need DB_BACKUP_PASSPHRASE — the db-backup
# container has it in its ambient env via docker-compose.backup.yml. The
# inner shell below checks that; requiring it here too would block a
# legitimate restore if the operator just forgot to export it locally.

echo "Starting database restoration process for: $BACKUP_FILENAME"
echo "WARNING: This will replace all data in the target database."
read -p "Are you sure you want to continue? (y/N): " -r REPLY
echo
case "$REPLY" in
    y|Y|yes|YES) ;;
    *) echo "Restoration cancelled."; exit 0;;
esac

# Runs before the backup, in the same transaction. Sets aside the SMS that went
# out ("sending" may have), as JSON, which survives dropping the table's enum
# types. Then empties the database. pg_restore --clean cannot do that: it drops
# only what the backup holds, and a newer table that references an older one
# blocks it. The public schema itself stays, since its default privileges give
# other roles access to the restored tables.
read -r -d '' SQL_BEFORE <<'SQL' || true
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL client_min_messages = warning;
CREATE TEMP TABLE sent_sms (record jsonb) ON COMMIT DROP;
DO $$
DECLARE
    command text;
BEGIN
    IF to_regclass('public.outgoing_sms') IS NOT NULL THEN
        INSERT INTO sent_sms
        SELECT to_jsonb(sms) FROM public.outgoing_sms sms WHERE status IN ('sent', 'sending');
    END IF;

    -- Tables come before sequences and types before functions, since a table's
    -- own sequence and a range type's own functions go with them.
    FOR command IN
        SELECT drops.command
        FROM (
            SELECT 1 AS step, format('DROP SCHEMA %I CASCADE', nspname) AS command
            FROM pg_namespace
            WHERE nspname !~ '^pg_' AND nspname NOT IN ('public', 'information_schema')
            UNION ALL
            SELECT 2, format('DROP EXTENSION IF EXISTS %I CASCADE', extname)
            FROM pg_extension
            WHERE extname <> 'plpgsql'
            UNION ALL
            SELECT CASE relkind WHEN 'S' THEN 4 ELSE 3 END,
                format('DROP %s IF EXISTS public.%I CASCADE',
                    CASE relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
                    relname)
            FROM pg_class
            WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'S')
            UNION ALL
            SELECT 5, format('DROP TYPE IF EXISTS public.%I CASCADE', typname)
            FROM pg_type
            WHERE typnamespace = 'public'::regnamespace
                AND (typtype IN ('e', 'd', 'r') OR typrelid IN (SELECT oid FROM pg_class WHERE relkind = 'c'))
            UNION ALL
            SELECT 6, format('DROP ROUTINE IF EXISTS public.%I(%s) CASCADE', proname, pg_get_function_identity_arguments(oid))
            FROM pg_proc
            WHERE pronamespace = 'public'::regnamespace
        ) drops
        ORDER BY drops.step
    LOOP
        EXECUTE command;
    END LOOP;
END
$$;
SQL

# Runs after the backup. The scheduler decides what to send from outgoing_sms,
# so with only the backup's rows it would send again what went out since. Unsent
# SMS are left out: they may announce a change the restore has undone, and the
# scheduler creates the reminders that are still due.
read -r -d '' SQL_AFTER <<'SQL' || true
-- The tables have no statistics yet, and a scan per record takes minutes.
SET LOCAL enable_seqscan = off;
DO $$
DECLARE
    sms jsonb;
    kept integer := 0;
    failed integer := 0;
    reason text;
BEGIN
    -- Fails, and so rolls back, if the file is not a backup of this application.
    PERFORM FROM public.households LIMIT 1;

    FOR sms IN SELECT record FROM pg_temp.sent_sms LOOP
        CONTINUE WHEN NOT EXISTS (SELECT FROM public.households WHERE id = sms->>'household_id');
        CONTINUE WHEN sms->>'status' = 'sending' AND EXISTS (
            SELECT FROM public.outgoing_sms
            WHERE idempotency_key = sms->>'idempotency_key' AND status = 'sent'
        );
        -- An earlier restore may have cleared the parcel that this backup has.
        sms := sms || jsonb_build_object('parcel_id', (
            SELECT id FROM public.food_parcels
            WHERE id = coalesce(
                sms->>'parcel_id',
                (SELECT parcel_id FROM public.outgoing_sms WHERE id = sms->>'id')
            )
        ));
        -- A row the backup's older schema cannot hold must not stop the restore.
        BEGIN
            DELETE FROM public.outgoing_sms
            WHERE id = sms->>'id' OR idempotency_key = sms->>'idempotency_key';
            INSERT INTO public.outgoing_sms
            SELECT * FROM jsonb_populate_record(NULL::public.outgoing_sms, sms);
            kept := kept + 1;
        EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN
            failed := failed + 1;
            reason := SQLERRM;
        END;
    END LOOP;

    RAISE INFO 'SMS log: kept % sent messages from before the restore', kept;
    IF failed > 0 THEN
        RAISE WARNING 'SMS log: % sent messages could not be kept and may be sent again: %', failed, reason;
    ELSIF kept = 0 THEN
        RAISE WARNING 'SMS log: nothing to keep, so messages sent after the backup may be sent again';
    END IF;
END
$$;
COMMIT;
SQL

echo "Restoring database from Object Store..."

# The container already has DB_BACKUP_PASSPHRASE in its env via
# docker-compose.backup.yml. We do NOT pass it via `-e` because that
# would put the secret in docker's argv (visible to `ps`).
# POSTGRES_DB is forwarded ONLY when the caller has explicitly set it
# (restore drills against a scratch database, e.g.
# POSTGRES_DB=matkassen_restore_drill). Without the guard, an unset
# value would clobber the container's own POSTGRES_DB with empty string.
EXEC_ENV_ARGS=(-e "BACKUP_FILENAME=$BACKUP_FILENAME")
if [ -n "${POSTGRES_DB:-}" ]; then
    EXEC_ENV_ARGS+=(-e "POSTGRES_DB=$POSTGRES_DB")
fi
EXEC_ENV_ARGS+=(-e "SQL_BEFORE=$SQL_BEFORE" -e "SQL_AFTER=$SQL_AFTER")
# Use bash explicitly rather than sh. On Alpine, /bin/sh is BusyBox ash,
# which supports the process-substitution / `builtin printf` patterns
# below only via ASH_BASH_COMPAT. The image has bash installed, so
# pinning to bash removes that implicit dependency.
$COMPOSE_CMD $COMPOSE_FILES --profile backup exec \
    "${EXEC_ENV_ARGS[@]}" \
    db-backup bash -c '
    set -euo pipefail
    set +x

    SRC_PATH="elastx:${SWIFT_CONTAINER}/${SWIFT_PREFIX:-backups}/"
    FILE="$BACKUP_FILENAME"
    echo "Source: ${SRC_PATH}${FILE}"

    if [ -z "${DB_BACKUP_PASSPHRASE:-}" ]; then
        echo "Error: DB_BACKUP_PASSPHRASE missing inside container"
        exit 1
    fi

    DOWNLOAD_FILE=$(mktemp -t restore_download.XXXXXX)
    PGPASS_FILE=$(mktemp -t .pgpass.XXXXXX)
    chmod 600 "$DOWNLOAD_FILE" "$PGPASS_FILE"
    cleanup() { rm -f "$DOWNLOAD_FILE" "$PGPASS_FILE"; }
    trap cleanup EXIT ERR

    echo "${POSTGRES_HOST}:5432:${POSTGRES_DB}:${POSTGRES_USER}:${POSTGRES_PASSWORD}" > "$PGPASS_FILE"
    export PGPASSFILE="$PGPASS_FILE"

    echo "Downloading encrypted backup..."
    rclone copyto "${SRC_PATH}${FILE}" "$DOWNLOAD_FILE" --retries=3

    echo "Decrypting and restoring (streaming, no plaintext on disk)..."
    # No --jobs because parallel restore needs a seekable file; we accept a
    # slower restore in exchange for never writing the decrypted dump to disk.
    # SQL_AFTER holds the COMMIT and is sent only once gpg and pg_restore have
    # both succeeded; without it psql disconnects and PostgreSQL rolls back.
    # Passphrase via `builtin printf | --passphrase-fd 0` rather than
    # herestring — anonymous pipe, no $TMPDIR spill. `builtin` forces
    # the bash builtin even if printf is shadowed.
    {
        printf "%s\n" "$SQL_BEFORE" \
            && builtin printf "%s" "$DB_BACKUP_PASSPHRASE" \
            | gpg --decrypt --batch --quiet --passphrase-fd 0 --pinentry-mode loopback \
                "$DOWNLOAD_FILE" \
            | pg_restore --file=- --no-owner --no-privileges --exit-on-error \
            && printf "%s\n" "$SQL_AFTER"
    } | psql \
        -h "$POSTGRES_HOST" \
        -U "$POSTGRES_USER" \
        -d "$POSTGRES_DB" \
        --no-password \
        --no-psqlrc \
        --quiet \
        --output=/dev/null \
        --set=ON_ERROR_STOP=1 \
        || { echo "Restore failed and was rolled back; the database is unchanged. If the connection to PostgreSQL was lost, check the data before starting web."; exit 1; }
'

echo "Database restoration completed successfully."
echo "Next: apply the migrations newer than the backup, then start web (docs/deployment-guide.md)."
