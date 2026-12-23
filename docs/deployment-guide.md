# Deployment Guide

## Overview

Docker Compose deployment to VPS with:

- Nginx reverse proxy
- Certbot SSL certificates
- PostgreSQL database
- Automated encrypted backups (GPG)
- GitHub Actions CI/CD

## Prerequisites

### Server Requirements

- **Operating System**: Ubuntu 24.04 LTS (or compatible)
- **Encryption Tools**: gnupg (GPG) - pre-installed on most Linux systems
- **Container Runtime**: Docker & Docker Compose v2.13+
- **Web Server**: Nginx
- **SSL**: Certbot (Let's Encrypt)

### Verifying GPG Installation

GPG is typically pre-installed on Ubuntu. Verify:

```bash
# Verify installation
gpg --version
# Should output: gpg (GnuPG) 2.x.x

# If not installed (rare)
sudo apt-get update
sudo apt-get install gnupg --yes
```

**Note**: The deployment scripts automatically verify GPG is available. Container images include GPG via Alpine packages (`apk add gnupg`).

## Environment Variable Management

A variable reaches the servers only if it is passed all the way through:

1. `.env.example`: document it.
2. GitHub Secrets, if it is sensitive.
3. Both `.github/workflows/init_deploy.yml` and `continuous_deployment.yml`:
    - a secret goes in the step's `env:` block **and** in the list of names passed to `.github/scripts/remote-run.sh`;
    - a plain value is an `export` in the remote script.
4. `scripts/write-env.sh`, which writes the server's `.env` for both `deploy.sh` and `update.sh`. Variables that only the backup container needs go in the `.env.backup` block.

**Never hardcode values in `docker-compose.yml`**.

### Example: Adding a Secret

```yaml
# In both workflows
env:
    NEW_FEATURE_API_KEY: ${{ secrets.NEW_FEATURE_API_KEY }}
run: |
    .github/scripts/remote-run.sh ... NEW_FEATURE_API_KEY <<'REMOTE'
```

```bash
# scripts/write-env.sh, inside the { ... } block that is piped to _write_env_install "$target"
printf 'NEW_FEATURE_API_KEY="%s"\n' "$NEW_FEATURE_API_KEY"
```

## Deployment Flow

### First-Time Setup

1. Manually trigger `.github/workflows/init_deploy.yml`
2. SSH into VPS
3. Creates directory structure
4. Copies deployment files
5. Generates SSL certificates
6. Starts all services

### Continuous Deployment

- **Staging**: Auto-deploys on push to `main` branch
- **Production**: Manual approval required after staging succeeds

Workflow: `.github/workflows/continuous_deployment.yml`

Validation and tests run on the pull request (`build.yml`); this workflow builds
and publishes images from the merged `main` commit. Routine updates replace only web and the stateless backup scheduler,
using immutable SHA tags and `--no-deps` so Compose cannot recreate PostgreSQL.
The update fails unless the intended image revisions are healthy, restart-free,
and the PostgreSQL container ID remains unchanged.

Public verification checks health and environment-specific scheduler policy,
canonical HTTPS routing, HSTS, GitHub provider discovery, protected-page sign-in
redirects, and unauthenticated admin rejection. Nginx, journald, Docker host
configuration, and database recovery are deliberately outside routine
application deployment.

Each deploy pulls new immutable `sha-*` images (about 0.3 GB for the app and
0.36 GB for the backup scheduler), so `update.sh` bounds what stays on disk.
Before pulling, and again after a successful deploy, it keeps per repository:

| Repository                         | Kept locally                                                                           |
| ---------------------------------- | -------------------------------------------------------------------------------------- |
| `matkassen`, `matkassen-db-backup` | the 3 newest releases, the release this deploy replaces, and anything a container uses |
| `postgres`                         | the newest image and anything a container uses                                         |
| `matkassen-postgres-rollback`      | `:previous`, the image the last PostgreSQL image update replaced (never pruned)        |

"Newest" is the image's `org.opencontainers.image.created` label (the CI run
time), not Docker's `Created` field, which keeps an old timestamp when the
builder reuses cached layers. Older `sha-*` tags stay in GHCR and can be pulled again.
Cleanup runs before the 5 GiB free-space check, so a disk filled by old
releases recovers on the next deploy instead of blocking it. Cleanup never
force-removes an image, never prunes all unused images (`-a`), and never
prunes a stopped PostgreSQL container.

### PostgreSQL Image Updates

Routine deploys never recreate or restart PostgreSQL, so changing the `db`
image in `docker-compose.yml` (for example a Dependabot minor bump) does not
reach the servers by itself. Every deploy prints a "PostgreSQL image not
applied" warning while the running image differs from the configured one.

Apply it with the **PostgreSQL image update** workflow (run manually from the
Actions tab) once the release containing the change is deployed to both
environments. It runs `scripts/postgres-image-update.sh` on staging, then waits
for production approval. Approve it outside food-parcel handout hours: on
production the script first takes a fresh backup with the nightly
`backup-db.sh` (upload plus full restore validation), then restarts PostgreSQL
on the new image. Downtime is one fast shutdown and start, normally a few
seconds, during which web requests fail. Staging keeps no backups by policy.

Before any downtime the script refuses when:

- the image is another PostgreSQL major version (see
  [PostgreSQL Major Upgrades](#postgresql-major-upgrades));
- anything other than the image would change: the `db` service definition
  (compared via Compose's configuration hash), the volume and network it
  resolves to, or anything else in Compose's dry-run plan;
- the image ships a different glibc, which can reorder text indexes (that
  needs a planned `REINDEX`);
- the production backup fails, or a deploy holds the host lock.

Afterwards it checks the image, health, the `households` table and web's
`/api/health`. Re-running the workflow when PostgreSQL already runs the image
the tag points to only repeats these checks. If Docker Hub rebuilt the tag in
the meantime, the re-run treats it as a new image: backup and restart again.

Before restarting, the script tags the old image as
`matkassen-postgres-rollback:previous` and prints the command that goes back to
it. The restart runs in its own session, so a dropped SSH connection or a
cancelled run cannot stop it halfway, and its output always goes to
`/tmp/matkassen-postgres-restart.log`. The script never rolls back on its own.
If PostgreSQL does not come back, run this in `/home/ubuntu/matkassen`; going
back is safe because minor versions share the on-disk format, and the command
waits for any restart that is still running:

```bash
echo 'services: {db: {image: "matkassen-postgres-rollback:previous"}}' | flock /tmp/matkassen-deploy.lock sudo docker compose -f docker-compose.yml -f - up -d --no-deps --force-recreate --pull never --wait --timeout 60 db
```

A restart can interrupt an SMS being sent. Such rows stay in `sending`:
pickup reminders and "parcels ended" messages are recovered automatically after
10 minutes, but enrollment and cancellation messages wait for manual review
(`recoverStaleSendingRecords` in `app/utils/sms/sms-service.ts`).

### PostgreSQL Major Upgrades

A new major version cannot read the old data directory, so it is a planned
migration, not an image update. Since PostgreSQL 18 the official image also
keeps its data in `/var/lib/postgresql/<major>/docker` and refuses to start on
a mount at the old `/var/lib/postgresql/data`, so the `db` volume is mounted at
`/var/lib/postgresql`. Each major gets its own volume (`postgres19_data`): the
upgrade restores into the new one and leaves the old one's data as it was, the
way back.

The backup image's `pg_dump` must be the server's major, since it refuses newer
servers, so `Dockerfile.db-backup` moves with the image. The newer client dumps
and validates against the older server too, which is what runs between the
deploy and the upgrade.

1. Merge the change of the `db` image, its volume and the backup client. The
   deploy leaves PostgreSQL alone, warns "PostgreSQL image not applied", and
   creates the new volume empty. Until step 2 is done, nothing may recreate the
   `db` container from `docker-compose.yml`: not **Initial deploy**, not
   `docker compose down` and `up`. Either would start web on the empty volume.
2. Outside food-parcel handout hours, and away from the 02:00 backup, run the
   **PostgreSQL major upgrade** workflow from the Actions tab. It runs
   `scripts/postgres-major-upgrade.sh` on staging, then waits for production
   approval. On a host already on the new major the script only checks it
   (on production with a backup), so running the workflow again lets
   production follow a staging-only run.

Before any downtime the script refuses unless `docker-compose.yml` names a
higher major on an unused, empty volume, and the old cluster has neither
another database nor `ALTER SYSTEM` settings, which the copy would leave
behind. On production it also requires a backup service whose `pg_dump` can
read the new major, then takes a validated backup. It stops web and the backup
service, recreates `db` on the new image and volume, starts the old image on
the old volume beside it as `matkassen-postgres-old`, and copies the roles and
the database with the new major's `pg_dumpall`, `pg_dump` and `pg_restore`. Web
starts again only when row counts, schema objects, roles and grants match
between the two clusters; on production a backup of the new cluster follows.
Web is down for a minute or two with the current data. Interrupted SMS sends
recover as described under [PostgreSQL Image Updates](#postgresql-image-updates).

The run continues on the host if the SSH session or the workflow goes away; its
output is in `/var/tmp/matkassen-postgres-major-upgrade.log`. If it fails before
web starts on the new major, it starts the old image on the old volume again by
itself, since nothing has written to the new cluster yet, and leaves the partial
copy in the new volume. During the copy neither web nor the new cluster restarts
on its own, so after a reboot mid-upgrade both stay down: go back with the
command the log printed when web stopped. Remove that volume before the next attempt, and revert
the change if that attempt is not soon, so that `docker-compose.yml` matches
what runs. If web started on the new major and then fails, the script prints
the command that goes back; that loses what web wrote on the new major. Once
the new major has run for a while, remove the old volume and the rollback image
`matkassen-postgres-rollback:<old major>` with the command the script prints at
the end.

Local development uses the new volume as well, so the next `docker compose up`
starts an empty database: run `pnpm run db:migrate` and the seed command in the
[testing guide](testing-guide.md#test-data-seeding). The old local data
stays in the `matkassen_postgres_data` volume until you remove it.

### SSH Host Identity Pinning

The deployment workflows reach the servers with plain `ssh` through
`.github/scripts/remote-run.sh`, which only connects when the server's host key
matches its line in `.github/ssh_known_hosts`:

| Environment  | Expected ED25519 SHA256 fingerprint                  |
| ------------ | ---------------------------------------------------- |
| `staging`    | `SHA256:InEd9kBkCx3ay+F0ujwNJhmSWaLz6OFYO9mTP0Eo2bM` |
| `production` | `SHA256:ujzu+noscaaXjN4IeCkOO7mzs3bkgTdfdrpqdccGLiE` |

Verify a key from the VPS provider console or an existing independently
trusted SSH session:

```bash
sudo ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256
```

Do not establish trust from an unauthenticated `ssh-keyscan` result alone. After
an intentional VPS rebuild or SSH host-key rotation, verify the new key through
a trusted channel, update its line in `.github/ssh_known_hosts`, and run staging
before approving production. An unexpected mismatch must be treated as a
possible wrong-host or man-in-the-middle event until the change is explained.

## Docker Services

`docker-compose.yml` runs `web` (Next.js) and `db` (PostgreSQL). `docker-compose.backup.yml` adds `db-backup` in production. Nginx and Certbot run on the host, not in Docker.

Run these on the server, in `~/matkassen`:

```bash
# View running services
sudo docker compose ps

# View logs (see production-logs.md for retained history)
sudo docker compose logs -f web

# Open a shell in the app container
sudo docker compose exec web sh

# Restart the app or Nginx
sudo docker compose restart web
sudo systemctl restart nginx
```

## Background Services

The SMS scheduler is started lazily on the first hit to `/api/health` (self-healing path in `app/api/health/route.ts`). The Docker container's `HEALTHCHECK` polls that route every 30 seconds, so the scheduler is running within a minute of any deploy without needing a custom server entrypoint.

**Safety**: Overlapping runs are prevented by flags inside the process, not by a database lock, so run a single web instance.

**Monitoring**:

```bash
curl https://your-domain.com/api/health
```

Check `checks.schedulerDetails.schedulerRunning` in the response.

## SSL Certificates

Certbot automatically renews certificates via cron job.

### Manual Renewal

```bash
sudo certbot renew
sudo systemctl reload nginx
```

### Certificate Locations

- **Staging**: `/etc/letsencrypt/live/staging.your-domain.com/`
- **Production**: `/etc/letsencrypt/live/your-domain.com/`

## Database

### Connection

```bash
# Connect to the database, with the container's own credentials
sudo docker compose exec db bash -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

### Backups

**All production database backups are encrypted with symmetric AES256 GPG before leaving the host.** The dump is piped directly from `pg_dump` into `gpg` — no intermediate plaintext file. The nightly validation step decrypts the backup and does a full `pg_restore` into a throwaway `matkassen_nightly_validate` database on the same Postgres instance; the scratch database is dropped at the end of the run. Plaintext data exists only inside the scratch DB during validation and is destroyed with it.

> ⚠️ **Scope caveat.** This proves "the backup is restorable into _this_ Postgres cluster." It is **not** a cross-host disaster-recovery drill: if the whole VPS is lost, you still have to provision a fresh cluster and restore onto it from Swift. That scenario is intentionally not automated.

#### Automated Encrypted Backups

Production backups run automatically via `Dockerfile.db-backup`, which runs `scripts/backup-db.sh` nightly at 02:00 Europe/Stockholm under supercronic. The script:

1. `pg_dump --format=custom --compress=9` piped directly into `gpg --symmetric --cipher-algo AES256` (no intermediate plaintext file).
2. Uploads the `.dump.gpg` file to the Elastx Swift container via `rclone`.
3. Sets `X-Delete-After` for 14-day automatic expiry as a defense-in-depth retention guarantee.
4. Full-restore validates the upload: creates `matkassen_nightly_validate`, streams `gpg --decrypt | pg_restore --exit-on-error` into it, runs a sentinel query (`SELECT to_regclass('public.households') IS NOT NULL`), drops the scratch DB. A wrong passphrase, corrupted upload, DDL incompatibility, or broken COPY stream fails the same night.
5. Pings the `backup` check on healthchecks.io: success, or `/fail` on any failure. A missing ping also alerts (see [Alerting](#alerting)).

**Cluster-level requirement**: the backup user needs `CREATEDB` to create and drop the scratch database. `deploy.sh` grants it on production; `update.sh` only verifies it and refuses to deploy without it. The widened privilege is cluster-level (the role can now create/drop databases), not app-level (it already owned every table in the app schema).

#### Encryption Details

- **Method**: Symmetric encryption using GPG (GnuPG)
- **Algorithm**: AES256
- **Passphrase**: Stored in GitHub Secrets as `DB_BACKUP_PASSPHRASE`, written to the host `.env.backup` by `deploy.sh` / `update.sh`, which only the backup container reads (`env_file` in `docker-compose.backup.yml`). The web container loads `.env`, so backup secrets never go there
- **Output filename**: `matkassen_backup_<timestamp>.dump.gpg` (binary GPG, not ASCII-armored — the payload is a PostgreSQL custom-format dump)

#### Setting Up Encrypted Backups

##### 1. Generate Strong Passphrase

```bash
# Generate 32-character random passphrase
openssl rand -base64 32

# Or use a passphrase generator
pwgen -s 32 1
```

**CRITICAL**: Store this passphrase securely. Backups cannot be restored without it.

##### 2. Create Storage Credentials

In the Elastx dashboard, create Application Credentials under **Identity → Application Credentials**, and a Swift container for the backups.

##### 3. Add to GitHub Secrets

Under **Settings → Secrets → Actions**, add:

- `DB_BACKUP_PASSPHRASE`: the passphrase from step 1
- `OS_APPLICATION_CREDENTIAL_ID` and `OS_APPLICATION_CREDENTIAL_SECRET`: the credentials from step 2
- `SWIFT_CONTAINER`: the name of the Swift container

A production deploy stops if any of them is missing.

##### 4. Deploy Changes

The secrets are automatically exported to the production environment via CI/CD workflows (backups are disabled on staging).

#### Manual Backup Trigger

To run a backup immediately rather than waiting for the 02:00 schedule:

```bash
export ENV_NAME=production   # backup-manage.sh refuses to run without this
./scripts/backup-manage.sh test
```

This runs the nightly script inside the running `db-backup` container, with that container's image, user and environment, so the same encryption, upload, and validation steps run as at 02:00. It never recreates the container or changes its image. If the container isn't running, it stops and points to `./scripts/backup-manage.sh start`.

#### Restoring Encrypted Backups

##### Safety Requirements

- **Interactive `y/N` confirmation** before any data is touched
- **Filename must end in `.dump.gpg`** — older unencrypted backups are not supported
- **Database will be completely replaced** with backup data, except the SMS log
- **All or nothing**: a restore that fails leaves the database unchanged

##### Restore Command

**Before you start**, know that:

- The restore runs in one transaction. If it fails, the database is exactly as it was before. If it succeeds, nothing entered after the backup is left, so take a fresh backup first as the way back (`sudo ENV_NAME=production ./scripts/backup-manage.sh test`).
- Tables and types added by migrations newer than the backup are removed too. The post-restore steps add them again, empty.
- Sent SMS are the exception: the script carries them over in `outgoing_sms`, so the scheduler doesn't send again what went out after the backup. It prints how many it kept. A `WARNING:  SMS log` line means that some or all could not be kept, for example on a new server with an empty database; households may then get a second message.
- Parcels booked, rescheduled or cancelled after the backup are back as they were. SMS sending starts within a minute of the app starting, based on that older data: reminders not yet sent go out with the old times, and a household whose next parcel was booked after the backup can be told that its parcels have ended. Households that already got a changed time or a cancellation keep that message, so contact them or make the change again.

Run this on the production server, with the backup container already up under the `backup` profile:

```bash
# The passphrase is already in the running db-backup container's env
# (from the host .env.backup written by deploy.sh/update.sh) — no local export
# needed. ENV_NAME=production is the script's production gate.

# Stop the app so nothing writes to the database during the restore
sudo docker compose stop web

# Restore by filename (no path — the script fetches from Swift)
sudo ENV_NAME=production ./scripts/backup-restore.sh matkassen_backup_20250101_020000.dump.gpg
```

The list of available backups is printed when you run the script with no arguments.

##### Restore Process

1. Validates filename is `.dump.gpg` and `ENV_NAME=production`. The passphrase comes from the running `db-backup` container's env (`docker-compose.backup.yml`), not the caller's shell — no local export needed.
2. Prompts for interactive `y/N` confirmation.
3. Inside the `db-backup` container, downloads the encrypted file from Swift to tmpfs.
4. In one transaction: sets the SMS log aside, empties the database, streams `gpg --decrypt | pg_restore | psql` so the decrypted dump never lands on disk, and puts the SMS log back. It commits only if every step succeeded.
5. Cleans up the encrypted download from tmpfs.

**Note**: `pg_restore` runs single-threaded (no `--jobs`) because parallel restore needs a seekable file, and we deliberately avoid writing the decrypted dump to disk. For matkassen-scale data this is well under the time we'd ever care about.

##### Post-Restore Steps

```bash
# 1. Apply any migrations newer than the backup
sudo docker compose run --rm --no-deps -T web pnpm run db:migrate

# 2. Start the application again
sudo docker compose start web

# 3. Verify that it works
curl https://your-domain.com/api/health
```

#### Passphrase Rotation

**When to rotate**:

- Suspected compromise
- Employee departure (if they had access)
- Every 12 months (best practice)

**Rotation procedure**:

1. Generate a new passphrase (`openssl rand -base64 32`).
2. Update the `DB_BACKUP_PASSPHRASE` GitHub Secret.
3. Re-deploy: `deploy.sh` / `update.sh` writes the new value into the host `.env.backup`, and recreating the `db-backup` container picks it up.
4. The next nightly backup will be encrypted with the new passphrase and the full-restore validation will confirm it works end-to-end.
5. **Old backups in Swift are still encrypted with the old passphrase.** Pick one of the two strategies below.

##### Strategy A: Wait out retention (routine rotation)

For a planned rotation, archive the old passphrase somewhere recoverable (password manager, sealed envelope in the office) and simply wait the 14-day Swift retention window. After that the last old-passphrase backup expires and every backup in Swift is readable with the new passphrase. Before discarding the old passphrase, list the backups (see [Monitoring](#monitoring)) and check that none are older than the rotation: an upload whose expiry header failed stays until it is deleted by hand. This is the right approach for scheduled rotations.

##### Strategy B: Re-encrypt in place (emergency rotation / suspected compromise)

If the old passphrase may have been exposed, don't wait — re-encrypt existing Swift objects with the new passphrase. Run this on the production server with both passphrases exported:

```bash
export OLD_PASS="old-passphrase-from-secret-history"
export NEW_PASS="new-passphrase-from-github-secrets"
export ENV_NAME=production

# List the objects that need rekeying. Single quotes: the Swift settings
# exist only inside the db-backup container (from .env.backup).
docker compose -f docker-compose.yml -f docker-compose.backup.yml \
    --profile backup exec -T db-backup \
    sh -c 'rclone lsf "elastx:${SWIFT_CONTAINER}/${SWIFT_PREFIX:-backups}" --include "matkassen_backup_*.dump.gpg"' \
    > /tmp/backups_to_rekey.txt
wc -l < /tmp/backups_to_rekey.txt
```

Stop if the listing printed an error or the count is 0: the loop below would then rekey nothing and still finish without an error. Otherwise continue in the same shell:

```bash
# For each, stream-rekey with no intermediate plaintext on disk.
# Passphrases arrive via process substitution / pipe rather than bash
# herestrings, so they never touch the filesystem even briefly.
# Value-less `-e OLD_PASS -e NEW_PASS` — docker inherits these from the
# caller's exported env, so the plaintext passphrases never land in
# the host's `docker compose` argv (visible to `ps auxfww`). Only FILE
# is passed by value because it's not a secret.
while read -r FILE; do
    docker compose -f docker-compose.yml -f docker-compose.backup.yml \
        --profile backup exec -T \
        -e OLD_PASS -e NEW_PASS -e FILE="$FILE" \
        db-backup bash -c '
            set -euo pipefail
            SRC="elastx:${SWIFT_CONTAINER}/${SWIFT_PREFIX:-backups}/${FILE}"
            TMPOUT=$(mktemp -t rekey.XXXXXX)
            trap "rm -f \"$TMPOUT\"" EXIT
            rclone cat "$SRC" \
                | gpg --decrypt --batch --passphrase-fd 3 --pinentry-mode loopback \
                    3< <(builtin printf "%s" "$OLD_PASS") \
                | gpg --symmetric --cipher-algo AES256 --batch \
                      --passphrase-fd 3 --pinentry-mode loopback \
                      --output "$TMPOUT" \
                      3< <(builtin printf "%s" "$NEW_PASS")
            # Verify the new object decrypts before overwriting the old one
            builtin printf "%s" "$NEW_PASS" \
                | gpg --decrypt --batch --passphrase-fd 0 --pinentry-mode loopback \
                    "$TMPOUT" | pg_restore --list >/dev/null
            rclone copyto "$TMPOUT" "$SRC" --retries=3
        '
done < /tmp/backups_to_rekey.txt

rm /tmp/backups_to_rekey.txt
```

After re-encryption, rotate any Swift credentials that shared the compromise window as a separate step, and consider whether to revoke database credentials too.

#### Backup Retention

**Production**: 14 days (managed by cloud storage expiry headers)

**Staging**: Optional (test data only)

**Location**: Elastx Swift object storage (cloud). No local backup copies are retained.

#### Monitoring

```bash
# Service status / recent logs
./scripts/backup-manage.sh status
./scripts/backup-manage.sh logs

# List recent backups in Swift (from inside the backup container)
docker compose -f docker-compose.yml -f docker-compose.backup.yml \
    --profile backup exec -T db-backup \
    sh -c 'rclone lsf "elastx:${SWIFT_CONTAINER}/${SWIFT_PREFIX:-backups}" --include "matkassen_backup_*.dump.gpg"'
```

A failed or missing nightly run makes healthchecks.io email you; a successful one sends nothing. If validation fails the script still uploads the file but reports a failure — investigate before relying on that backup.

#### Troubleshooting

**Backup container exits immediately with "DB_BACKUP_PASSPHRASE is not set"**

- The host `.env.backup` does not contain the variable (re-run `deploy.sh` / `update.sh` after confirming the GitHub Secret is set), or the `db-backup` service in `docker-compose.backup.yml` no longer reads `.env.backup`.

**healthchecks.io reports the `backup` check down**

The email only says that the run failed or did not arrive; the reason is in the backup container logs:

```bash
sudo docker compose -f docker-compose.yml -f docker-compose.backup.yml \
    --profile backup logs --since 4h db-backup
```

Match the log output to one of these:

- `could not create scratch DB` and a hint mentioning `CREATEDB` → the backup role is missing the `CREATEDB` grant. `deploy.sh` grants it on production and `update.sh` refuses to deploy without it, so this usually means the role was changed by hand. Fix manually: `docker compose exec -T db bash -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER USER \"$POSTGRES_USER\" CREATEDB;"'`.
- `pg_restore errored` → the decrypted dump didn't apply cleanly. Usually a DDL version skew between the dumping and restoring Postgres (both are the same instance, so this only happens if someone bumped the image tag mid-flight). Look for the `pg_restore:` error line just above.
- `sentinel query returned 'f'` → the `households` table didn't survive the restore. Most commonly an empty or truncated dump; rarer: the schema was renamed and the sentinel check needs updating.
- `decryption failed` → passphrase mismatch between encrypt and decrypt. Shouldn't happen (same env var in one run) — but check for stray edits and whether the container was restarted mid-run.
- `unable to download backup file` → transient Swift or network issue, usually self-resolves the next night.

**Restore fails with `gpg: decryption failed: Bad session key`**

- Wrong passphrase. The passphrase used to encrypt the backup must match exactly. Old backups encrypted with a previous passphrase need that previous passphrase.

**Restore fails with `pg_restore: error: input file does not appear to be a valid archive`**

- Decryption succeeded but the dump payload is corrupted. Try a different backup. If multiple backups in a row are corrupted, the live database may have produced a bad dump and the backup script should fail validation — check the `backup` check's history on healthchecks.io.

### Migrations

Deploys run `pnpm run db:migrate`: `update.sh` before it replaces the web container, `deploy.sh` after the services are up. See [deploy-window backward compatibility](database-guide.md#deploy-window-backward-compatibility).

## Nginx Configuration

Nginx runs on the host. `deploy.sh` generates its configuration from `nginx/nginx.conf.template` with `nginx/generate-nginx-config.sh` and installs `nginx/shared.conf` next to it; `update.sh` leaves both untouched. See [`nginx/README.md`](../nginx/README.md).

## Deployment Scripts

### `deploy.sh`

First-time deployment:

- Sets up environment, Nginx and certificates
- Pulls the images built by the workflow
- Starts services
- Runs migrations

### `update.sh`

Incremental updates:

- pulls the workflow's immutable images;
- applies backward-compatible migrations from the candidate image while the
  current web container remains available;
- replaces only web and the production backup scheduler with `--no-deps`;
- waits for the production backup scheduler to become healthy;
- verifies exact images, zero immediate restarts, and an unchanged PostgreSQL
  container before external checks;
- removes release images beyond the retention limits before checking free
  space and again after a successful deploy;
- warns when the running PostgreSQL image differs from `docker-compose.yml`;
  and
- leaves nginx, journald, Docker host configuration, and PostgreSQL lifecycle
  untouched.

## Monitoring & Health Checks

### Health Endpoint

```bash
curl https://your-domain.com/api/health
```

Returns, among other details:

```json
{
    "status": "healthy",
    "timestamp": "2026-01-01T12:00:00.000Z",
    "service": "matkassen-web",
    "checks": {
        "webServer": "ok",
        "database": "ok",
        "scheduler": "healthy",
        "diskSpace": "ok"
    }
}
```

`status` is `degraded` (still HTTP 200) if the scheduler or disk check fails, and `unhealthy` (503) if the database is unreachable.

### Docker Health Checks

```yaml
# docker-compose.yml
healthcheck:
    test: ["CMD", "curl", "-f", "http://localhost:3000/api/health"]
    interval: 30s
    timeout: 10s
    retries: 3
```

### Alerting

Production alerts are emails from [healthchecks.io](https://healthchecks.io). Each job pings its own check there; healthchecks.io emails when a check reports a failure or misses its schedule, and again when it recovers. Nothing is sent while everything works. Pings have no body, so no personal data leaves the server.

| Check                | Pinged by                          | Expected                  | Down means                                                                                                                                        |
| -------------------- | ---------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `site`               | web container, every 5 min         | every 5 min, 30 min grace | `https://matcentralen.com/api/health` unreachable or not healthy (database, scheduler or disk) for 35 min, or the server or web container is down |
| `backup`             | `scripts/backup-db.sh`             | 02:00 daily, 1 h grace    | backup or restore validation failed, no automatic expiry set, or no run                                                                           |
| `sms-scheduler`      | SMS loop, after each completed run | every 5 min, 15 min grace | no completed SMS run for 20 min                                                                                                                   |
| `sms-credits`        | SMS loop                           | every 5 min, 1 h grace    | HelloSMS credits below 100 (top up), or balance unreadable                                                                                        |
| `sms-delivery`       | daily SMS check                    | 08:00 daily, 1 h grace    | SMS failed in the last 24 h, or sent 24–48 h ago and still unconfirmed (see the SMS admin page)                                                   |
| `sms-reconciliation` | hourly status check                | hourly, 3 h grace         | no clean run for 4 hours                                                                                                                          |
| `anonymization`      | weekly anonymization               | Sunday 02:00, 2 h grace   | errors, or no run                                                                                                                                 |
| `org-sync`           | daily org membership sync          | 03:00 daily, 1 h grace    | errors, or no run                                                                                                                                 |

Jobs that retry on their own (`site`, `sms-scheduler`, `sms-reconciliation`) send nothing when a run fails, so a single transient error stays quiet and only a failure that outlasts the grace period alerts. The other checks report a failure at once. `site` fetches the public URL through DNS, TLS and nginx, the way users reach the site; it runs on the server itself, so it cannot see a firewall that blocks traffic from outside. A failed deploy fails its GitHub Actions run, and GitHub emails about that.

**Setup**, in this order:

1. Create a project on healthchecks.io (the free Hobbyist plan is enough) and check that its email integration is on.
2. Store the project's ping key as the GitHub secret `HEALTHCHECKS_PING_KEY`. The deploy writes it to `.env`; `deploy.sh` and `update.sh` refuse a production deploy without it. Staging has no key, so it sends no pings.
3. Deploy to production.
4. Run `./scripts/healthchecks-setup.sh` with a read-write API key from the project settings. It creates the checks above and pings each new one once, since a new check never alerts before its first ping. Re-run it after changing a schedule; it updates the existing checks.

**Handing over**: invite the new maintainer to the project's team on healthchecks.io and change the email integration to their address.

## Security

### GitHub OAuth Setup

Set these as GitHub Secrets (see the [auth guide](auth-guide.md#github-oauth-configuration) for what they are):

- `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`, `AUTH_SECRET`
- `AUTH_GITHUB_APP_ID`, `AUTH_GITHUB_APP_INSTALLATION_ID`, `AUTH_GITHUB_APP_PRIVATE_KEY`

`GITHUB_ORG` is set in the workflows and deploy scripts, and `AUTH_URL` is derived from the domain.

### Content Security Policy

Set in `middleware.ts`:

- Reports violations to `/api/csp-report`
- Logs for monitoring

### Rate Limiting

Currently handled at Nginx level. Consider implementing:

- Per-IP rate limits
- API endpoint throttling
- Abuse detection

## Troubleshooting

### App Won't Start

```bash
# Check logs
sudo docker compose logs web

# Common issues:
# - Missing environment variables (check .env file)
# - Database connection failed (check db logs)
# - Migration failed (check migration history)
```

### Database Connection Issues

```bash
# Check database is running
sudo docker compose ps db

# Check that the app reaches it (checks.database should be "ok")
curl https://your-domain.com/api/health
```

### SSL Certificate Issues

```bash
# Check certificate expiry
sudo certbot certificates

# Force renewal
sudo certbot renew --force-renewal
```

### Out of Disk Space

```bash
# Check disk usage
df -h
sudo docker system df
sudo journalctl --disk-usage

# Safe first cleanup: does not delete named volumes or tagged rollback images
sudo docker container prune
sudo docker image prune
```

Old release images are removed by every deploy (see Continuous Deployment), so
re-running the latest deployment frees space too. Do not use
`docker system prune -a --volumes` as a routine recovery command. It removes
every unused image, including the previous release, and can remove unused
named volumes. Inspect `sudo docker system df -v` before deleting anything else
manually.

## Rollback Procedure

Automated rollback is intentionally not part of the forward-deployment
hardening. Until the compact image-only rollback workflow is added and rehearsed
on staging, prefer a forward fix. A deploy never removes the release it
replaced, so that image stays on disk at least until the next deploy, and
normally longer as one of the three newest (see Continuous Deployment). Any
older `sha-*` image can be pulled from GHCR again.

Routine recovery must never restore a database backup or attempt automatic
down-migrations. Every normal migration must keep the prior application image
compatible through the expand → migrate → contract pattern. Database restore is
a separate disaster-recovery operation.

Changes to Compose, nginx, PostgreSQL, journald, systemd, certificates, or VPS
storage are planned infrastructure releases with their own recovery notes; they
are not ordinary application rollbacks. PostgreSQL minor image updates have
their own workflow and recovery command (see PostgreSQL Image Updates).

## Performance Tuning

### Next.js Production Mode

```dockerfile
# Dockerfile
ENV NODE_ENV=production
RUN pnpm run build
```

### PostgreSQL Tuning

```yaml
# docker-compose.yml
db:
    command: postgres -c shared_buffers=256MB -c max_connections=100
```

### Nginx Caching

```nginx
location /_next/static/ {
    proxy_cache_valid 200 7d;
    proxy_pass http://app:3000;
}
```

## Related Documentation

- **Development**: See `docs/dev-guide.md` for local setup
- **Database**: See `docs/database-guide.md` for migration workflow
- **Authentication**: See `docs/auth-guide.md` for GitHub OAuth setup
