#!/bin/bash

# Migrates a throwaway PostgreSQL of the version in docker-compose.yml with the
# real app image, then starts the server on it. Needs Docker and jq:
#
#   docker build -t matkassen-app:ci .
#   ./__tests__/scripts/app-image.postgres.sh matkassen-app:ci

set -euo pipefail

APP_IMAGE=${1:?Usage: $0 <app image>}
cd "$(dirname "$0")/../.."
DB_IMAGE=$(sed -n 's/^ *image: \(postgres:.*\)$/\1/p' docker-compose.yml)
RUN="matkassen-app-test-$$-$RANDOM"
WORK=$(mktemp -d)
FAILURES=0

cleanup() {
    docker rm -fv "$RUN-db" "$RUN-web" >/dev/null 2>&1 || true
    docker network rm "$RUN" >/dev/null 2>&1 || true
    rm -rf "$WORK"
}
trap cleanup EXIT

# The restrictions of the web service in docker-compose.yml.
APP_ARGS=(
    --network "$RUN" --read-only --tmpfs "/tmp:noexec,nosuid,size=100m"
    --cap-drop ALL --security-opt no-new-privileges:true
    -e NODE_ENV=production -e DATABASE_URL=postgres://pgadmin:test@db:5432/matkassen
    -e NEXT_PUBLIC_BRAND_NAME=CI -e NEXT_PUBLIC_BASE_URL=http://localhost:3000
    -e AUTH_SECRET=ci-only-placeholder -e GITHUB_ORG=ci -e HELLO_SMS_TEST_MODE=true
)

docker network create --internal "$RUN" >/dev/null
docker run -d --name "$RUN-db" --network "$RUN" --network-alias db --tmpfs /var/lib/postgresql \
    -e POSTGRES_USER=pgadmin -e POSTGRES_PASSWORD=test -e POSTGRES_DB=matkassen "$DB_IMAGE" >/dev/null

sql() {
    docker exec -i "$RUN-db" psql -X -q -At -v ON_ERROR_STOP=1 -U pgadmin -d matkassen -c "$1"
}

# Runs the deploy's migration command, on the image's own migrations or on those in $1.
# Prints "ok" or "failed", then how many migrations the database has.
migrate() {
    local result=ok mount=()
    [ $# -eq 0 ] || mount=(-v "$1:/app/migrations:ro")
    docker run --rm "${APP_ARGS[@]}" ${mount[@]+"${mount[@]}"} "$APP_IMAGE" pnpm run db:migrate \
        >"$WORK/log" 2>&1 || result=failed
    echo "$result $(sql 'SELECT count(*) FROM drizzle.__drizzle_migrations')"
}

check() {
    if [ "$2" = "$3" ]; then
        echo "ok   - $1"
    else
        echo "FAIL - $1: expected '$3', got '$2'"
        tail -30 "$WORK/log" | sed 's/^/    /'
        FAILURES=$((FAILURES + 1))
    fi
}

for attempt in $(seq 1 60); do
    docker exec "$RUN-db" pg_isready -q -h 127.0.0.1 -U pgadmin && break
    [ "$attempt" -lt 60 ] || { echo "PostgreSQL did not start"; exit 1; }
    sleep 0.5
done

TOTAL=$(jq '.entries | length' migrations/meta/_journal.json)
cp -R migrations "$WORK/behind"
jq '.entries |= .[:-1]' migrations/meta/_journal.json >"$WORK/behind/meta/_journal.json"
cp -R migrations "$WORK/broken"
jq '.entries += [.entries[-1] | .idx += 1 | .when += 1 | .tag = "9999_broken"]' \
    migrations/meta/_journal.json >"$WORK/broken/meta/_journal.json"
printf 'CREATE TABLE half_done (id integer);\n--> statement-breakpoint\nSELECT * FROM no_such_table;\n' \
    >"$WORK/broken/9999_broken.sql"
chmod -R a+rX "$WORK"

check "an empty database gets every migration but the last" "$(migrate "$WORK/behind")" "ok $((TOTAL - 1))"
check "a database one migration behind gets the last" "$(migrate)" "ok $TOTAL"
check "an up-to-date database gets nothing" "$(migrate)" "ok $TOTAL"
check "a failing migration fails the command" "$(migrate "$WORK/broken")" "failed $TOTAL"
check "it fails on the broken statement" "$(grep -c 'relation "no_such_table" does not exist' "$WORK/log" | sed 's/^[1-9].*/yes/')" "yes"
check "a failing migration is rolled back" "$(sql "SELECT to_regclass('half_done') IS NULL")" "t"

docker run -d --name "$RUN-web" "${APP_ARGS[@]}" "$APP_IMAGE" >/dev/null
# The first health check starts the scheduler.
for attempt in $(seq 1 60); do
    docker exec "$RUN-web" curl -fsS -m 5 http://localhost:3000/api/health >"$WORK/health" 2>/dev/null && break
    [ "$attempt" -lt 60 ] || echo '{}' >"$WORK/health"
    sleep 0.5
done
docker logs "$RUN-web" >"$WORK/log" 2>&1
check "the server runs on the image's own node_modules" \
    "$(jq -r '"\(.status) \(.checks.database) \(.checks.schedulerDetails.schedulerRunning)"' "$WORK/health")" \
    "healthy ok true"


# The help pages are what loads jsdom. An invalid session gets past the middleware, which only
# looks for the cookie, so the page's modules load before it turns the visitor away.
COOKIE=$(sed -n 's/^export const SESSION_COOKIE_NAME = "\(.*\)";$/\1/p' app/utils/auth/session-cookie.ts)
HELP=$(docker exec "$RUN-web" curl -s -m 20 -o /dev/null -w '%{http_code}' -H "Cookie: $COOKIE=invalid" \
    http://localhost:3000/sv/help/overview || true)
docker logs "$RUN-web" >"$WORK/log" 2>&1
check "the help pages find their modules" "$HELP" "200"

# CSP blocks every script without the request's nonce, which a prerendered page can't have.
NOT_FOUND=$(docker exec "$RUN-web" curl -s -i -m 20 http://localhost:3000/sv/auth/no-such-page || true)
NONCE=$(sed -n "s/^content-security-policy:.*'nonce-\([^']*\)'.*/\1/p" <<<"$NOT_FOUND")
BLOCKED=$(grep -o '<script[^>]*' <<<"$NOT_FOUND" | grep -vcF " nonce=\"$NONCE\"" || true)
docker logs "$RUN-web" >"$WORK/log" 2>&1
check "the 404 page has scripts" "$(grep -c '<script' <<<"$NOT_FOUND" | sed 's/^[1-9].*/yes/')" "yes"
check "CSP lets every script on the 404 page run" \
    "$(sed -n '1s/^HTTP[^ ]* \([0-9]*\).*/\1/p' <<<"$NOT_FOUND"), $BLOCKED blocked" "404, 0 blocked"

[ "$FAILURES" -eq 0 ]
