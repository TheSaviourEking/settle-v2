#!/usr/bin/env bash
# Restore drill: prove the newest backup in object storage restores and the ledger still balances.
#   deploy/postgres/restore-drill.sh {environment}
# Reads the WAL-G settings from deploy/env/{environment}.owner.env (override with SETTLE_ENV_FILE), and
# restores with the image the deploys build, settle-postgres:{environment} (override with SETTLE_POSTGRES_IMAGE).
# NEVER touches the live database: it starts a throwaway container on its own network with a temp
# volume, with archiving switched off (so the copy cannot write into the real backup prefix), and
# removes all three on every exit path. Exits 0 only if balance-check.sql returns zero rows.
set -euo pipefail

ENVIRONMENT="${1:?usage: restore-drill.sh ENVIRONMENT}"
case "$ENVIRONMENT" in *[!a-z0-9_-]* | "") echo "bad environment name" >&2; exit 2 ;; esac

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${SETTLE_ENV_FILE:-$HERE/../env/${ENVIRONMENT}.owner.env}"
# Deploys build settle-postgres:{environment} (scripts/deploy.sh); SETTLE_POSTGRES_IMAGE overrides it (the e2e).
IMAGE="${SETTLE_POSTGRES_IMAGE:-settle-postgres:${ENVIRONMENT}}"
READY_TIMEOUT="${DRILL_READY_TIMEOUT:-600}"
# Newest journal entry must be no older than this (default 48h): a WAL gap that stops recovery early fails.
MAX_AGE="${DRILL_MAX_AGE_SECONDS:-172800}"
[ -r "$ENV_FILE" ] || { echo "drill: cannot read $ENV_FILE" >&2; exit 2; }
# Fail closed: the backups are encrypted, so the key must be present and well formed.
KEY_="$(grep -E '^WALG_LIBSODIUM_KEY=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
[[ "$KEY_" =~ ^[0-9a-fA-F]{64}$ ]] || { echo "drill: WALG_LIBSODIUM_KEY in $ENV_FILE must be exactly 64 hex characters" >&2; exit 2; }

NAME="settle-drill-${ENVIRONMENT}-$$"
NET="$NAME"
VOL="$NAME"
DATA=/var/lib/postgresql/data
# host.docker.internal lets a drill reach an object store on the host (MinIO in the e2e); harmless otherwise.
COMMON=(--network "$NET" --env-file "$ENV_FILE" --add-host host.docker.internal:host-gateway -v "$VOL:$DATA")

cleanup() {
  docker rm -f -v "$NAME" >/dev/null 2>&1 || true
  docker rm -f -v "$NAME-fetch" >/dev/null 2>&1 || true
  docker volume rm -f "$VOL" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM

docker network create "$NET" >/dev/null
docker volume create "$VOL" >/dev/null

echo "drill: fetching LATEST base backup of ${ENVIRONMENT}"
docker run --rm --name "$NAME-fetch" --user postgres "${COMMON[@]}" "$IMAGE" \
  bash -euc "wal-g backup-fetch $DATA LATEST
    touch $DATA/recovery.signal
    # Replay WAL from object storage up to the last archived segment, then promote.
    echo \"restore_command = 'wal-g wal-fetch %f %p'\" >> $DATA/postgresql.auto.conf
    chmod 0700 $DATA"

echo "drill: starting throwaway postgres and replaying WAL"
docker run -d --name "$NAME" "${COMMON[@]}" "$IMAGE" \
  postgres -c archive_mode=off -c archive_command=/bin/true -c max_connections=100 >/dev/null

# Owner role and database names come from the restored cluster's env file.
PGUSER_="$(grep -E '^POSTGRES_USER=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
PGDB_="$(grep -E '^POSTGRES_DB=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
: "${PGUSER_:?POSTGRES_USER missing from $ENV_FILE}" "${PGDB_:?POSTGRES_DB missing from $ENV_FILE}"
psql_() { docker exec -i -u postgres "$NAME" psql -X -v ON_ERROR_STOP=1 -U "$PGUSER_" -d "$PGDB_" "$@"; }

deadline=$((SECONDS + READY_TIMEOUT))
until [ "$(psql_ -At -c 'select pg_is_in_recovery()' 2>/dev/null || echo t)" = "f" ]; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" != "true" ]; then
    echo "drill: FAILED, the restored postgres exited:" >&2
    docker logs --tail 40 "$NAME" >&2 || true
    exit 1
  fi
  [ "$SECONDS" -lt "$deadline" ] || { echo "drill: FAILED, recovery did not finish in ${READY_TIMEOUT}s" >&2; exit 1; }
  sleep 2
done
echo "drill: recovery complete"

echo "drill: row counts"
psql_ -At -F ' ' <<'SQL'
select 'journal_entries', count(*) from journal_entries
union all select 'postings', count(*) from postings
union all select 'users', count(*) from users;
SQL

entries="$(psql_ -At -c 'select count(*) from journal_entries')"
[ "$entries" -gt 0 ] || { echo "drill: FAILED, the restored ledger has no journal entries" >&2; exit 1; }
read -r latest age <<<"$(psql_ -At -F ' ' -c "select to_char(max(created_at) at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), extract(epoch from now() - max(created_at))::bigint from journal_entries")"
echo "drill: latest restored journal entry: $latest (${age}s ago)"
[ "$age" -le "$MAX_AGE" ] || { echo "drill: FAILED, latest journal entry is older than ${MAX_AGE}s: recovery may have stopped early" >&2; exit 1; }

echo "drill: balance-check.sql"
rows="$(psql_ -At -F '|' < "$HERE/balance-check.sql")"
if [ -n "$rows" ]; then
  echo "drill: FAILED, the ledger does not balance:" >&2
  echo "$rows" >&2
  exit 1
fi
echo "drill: OK, balance-check returned zero rows"
