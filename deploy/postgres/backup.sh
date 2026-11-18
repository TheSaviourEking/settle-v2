#!/usr/bin/env bash
# Nightly base backup: wal-g backup-push, then keep the newest 14 FULL backups.
# Runs inside the settle-postgres image as the postgres user (the compose `backup` service does this):
#   docker compose --profile tools run --rm backup
# from the host's cron or a systemd timer. Exits non-zero on any failure; when SENTRY_DSN is set the
# run is also reported as a Sentry cron check-in, slug pg-backup-{environment}.
set -euo pipefail

: "${SETTLE_ENV:?SETTLE_ENV is required}"
: "${WALG_S3_PREFIX:?WALG_S3_PREFIX is required}"
settle-require-key
export PGHOST="${PGHOST:-postgres}"
export PGUSER="${PGUSER:-${POSTGRES_USER:?POSTGRES_USER is required}}"
export PGPASSWORD="${PGPASSWORD:-${POSTGRES_PASSWORD:-}}"
export PGDATABASE="${PGDATABASE:-${POSTGRES_DB:-$PGUSER}}"
PGDATA="${PGDATA:-/var/lib/postgresql/data}"
SLUG="pg-backup-${SETTLE_ENV}"

# https://KEY@HOST/PROJECT -> https://HOST/api/PROJECT/cron/SLUG/KEY/?status=...
checkin() {
  local status="$1" dsn="${SENTRY_DSN:-}"
  [ -n "$dsn" ] || return 0
  local re='^(https?)://([^@/]+)@([^/]+)/([0-9]+)$'
  [[ "$dsn" =~ $re ]] || { echo "backup: SENTRY_DSN not understood, skipping check-in" >&2; return 0; }
  curl -fsS -m 10 -o /dev/null \
    "${BASH_REMATCH[1]}://${BASH_REMATCH[3]}/api/${BASH_REMATCH[4]}/cron/${SLUG}/${BASH_REMATCH[2]}/?status=${status}&environment=${SETTLE_ENV}" \
    || echo "backup: Sentry check-in (${status}) failed, continuing" >&2
}

failed() {
  local rc=$?
  echo "backup: FAILED (exit ${rc})" >&2
  checkin error
  exit "$rc"
}
trap failed ERR

checkin in_progress
wal-g backup-push "$PGDATA"
wal-g delete retain FULL 14 --confirm
checkin ok
echo "backup: ok (${SLUG})"
