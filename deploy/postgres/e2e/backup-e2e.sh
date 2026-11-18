#!/usr/bin/env bash
# pnpm backup:e2e: MinIO + the WAL-G postgres image. Writes ledger entries, pushes a base backup, writes
# more, runs restore-drill.sh against MinIO and checks the post-backup entries are present and the
# balance check passes; then breaks the books and checks the drill fails. Everything it creates is
# removed on exit. Credentials are generated per run and never written into the repo.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
# The official minio/minio images are no longer published to Docker Hub; this is Bitnami's archived MinIO.
MINIO_IMAGE="${MINIO_IMAGE:-bitnamilegacy/minio:2025.7.23-debian-12-r3}"
ID="e2e$$"
NET="settle-backup-$ID"
PG="settle-backup-pg-$ID"
MINIO="settle-backup-minio-$ID"
VOL="settle-backup-vol-$ID"
IMAGE="settle-postgres:$ID"
WORK="$(mktemp -d)"
DATA=/var/lib/postgresql/data

cleanup() {
  local rc=$?
  docker rm -f -v "$PG" "$MINIO" >/dev/null 2>&1 || true
  docker volume rm -f "$VOL" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  [ "$rc" -eq 0 ] && echo "e2e: PASS" || echo "e2e: FAIL (exit $rc)" >&2
}
trap cleanup EXIT

fail() { echo "e2e: assertion failed: $*" >&2; exit 1; }
rand() { openssl rand -hex "$1"; }

MINIO_USER="e2e$(rand 6)"; MINIO_PASS="$(rand 16)"; PGPASS="$(rand 12)"; KEY="$(rand 32)"
BUCKET=settle-backups

echo "e2e: building $IMAGE"
docker build -q -t "$IMAGE" "$ROOT/deploy/postgres" >/dev/null
docker network create "$NET" >/dev/null
docker volume create "$VOL" >/dev/null

echo "e2e: starting MinIO"
docker run -d --name "$MINIO" --network "$NET" --network-alias minio -p 127.0.0.1::9000 \
  -e MINIO_ROOT_USER="$MINIO_USER" -e MINIO_ROOT_PASSWORD="$MINIO_PASS" -e MINIO_DEFAULT_BUCKETS="$BUCKET" \
  "$MINIO_IMAGE" >/dev/null
HOST_PORT="$(docker port "$MINIO" 9000/tcp | head -1 | sed 's/.*://')"
for _ in $(seq 60); do
  curl -fsS "http://127.0.0.1:$HOST_PORT/minio/health/ready" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "http://127.0.0.1:$HOST_PORT/minio/health/ready" >/dev/null || fail "MinIO not ready"
sleep 3 # the default bucket is created just after the health endpoint turns ready

common_env() { # $1 = endpoint
  cat <<ENV
POSTGRES_USER=settle
POSTGRES_PASSWORD=$PGPASS
POSTGRES_DB=settle
WALG_S3_PREFIX=s3://$BUCKET/e2e
AWS_ENDPOINT=$1
AWS_ACCESS_KEY_ID=$MINIO_USER
AWS_SECRET_ACCESS_KEY=$MINIO_PASS
AWS_REGION=us-east-1
WALG_LIBSODIUM_KEY=$KEY
WALG_COMPRESSION_METHOD=zstd
ENV
}
common_env "http://minio:9000" > "$WORK/pg.env"
common_env "http://host.docker.internal:$HOST_PORT" > "$WORK/drill.env"
chmod 600 "$WORK"/*.env

echo "e2e: starting postgres with archiving on"
docker run -d --name "$PG" --network "$NET" --network-alias postgres --env-file "$WORK/pg.env" -v "$VOL:$DATA" "$IMAGE" \
  postgres -c max_connections=100 -c archive_mode=on -c "archive_command=wal-g wal-push %p" -c archive_timeout=60 >/dev/null
for _ in $(seq 60); do
  docker exec "$PG" pg_isready -U settle -d settle -h 127.0.0.1 >/dev/null 2>&1 && break
  sleep 1
done
sql() { docker exec -i -u postgres "$PG" psql -X -q -At -v ON_ERROR_STOP=1 -U settle -d settle "$@"; }

echo "e2e: migrating"
for f in "$ROOT"/packages/persistence/migrations/*.sql; do sql < "$f" >/dev/null; done

# A balanced two-posting deposit: user_available up, holder up, USD, entry $1.
sql >/dev/null <<'SQL'
insert into ledger_accounts (key, kind, normal_side) values ('user:u1:available', 'user_available', 'credit'), ('holder:p:acc:USDC', 'holder', 'debit');
insert into users (id, username, display_name) values ('00000000-0000-0000-0000-000000000001', 'e2e_user', 'E2E');
SQL
add_entries() { # $1 = first index, $2 = last index
  sql >/dev/null <<SQL
do \$\$
declare n int; e uuid;
begin
  for n in $1..$2 loop
    e := gen_random_uuid();
    insert into journal_entries (id, kind, idempotency_key, cause) values (e, 'deposit', 'e2e-' || n, '{}'::jsonb);
    insert into postings (entry_id, account_key, amount) values (e, 'user:u1:available', n * 1000), (e, 'holder:p:acc:USDC', -n * 1000);
  end loop;
end \$\$;
SQL
}
archive_barrier() { # force the current WAL segment out and wait until it is in object storage
  local seg
  seg="$(sql -c "select pg_walfile_name(pg_switch_wal())")"
  for _ in $(seq 90); do
    [ "$(sql -c "select coalesce(last_archived_wal, '') >= '$seg' from pg_stat_archiver")" = "t" ] && return 0
    sleep 1
  done
  fail "WAL segment $seg was not archived"
}

echo "e2e: encryption fails closed"
for bad in "" "not-hex" "$(rand 31)"; do
  if docker run --rm --env-file "$WORK/pg.env" -e WALG_LIBSODIUM_KEY="$bad" "$IMAGE" archive-wal /dev/null >"$WORK/k.out" 2>&1; then fail "archive-wal accepted key '$bad'"; fi
  grep -q 'WALG_LIBSODIUM_KEY' "$WORK/k.out" || fail "archive-wal failed for the wrong reason"
  if docker run --rm --env-file "$WORK/pg.env" -e WALG_LIBSODIUM_KEY="$bad" -e SETTLE_ENV=e2e "$IMAGE" settle-backup >/dev/null 2>&1; then fail "backup.sh accepted key '$bad'"; fi
  if docker run --rm --env-file "$WORK/pg.env" -e WALG_LIBSODIUM_KEY="$bad" "$IMAGE" postgres -c archive_mode=on >"$WORK/k.out" 2>&1; then fail "postgres started with archive_mode=on and key '$bad'"; fi
  grep -q 'refusing to start' "$WORK/k.out" || fail "entrypoint refused for the wrong reason"
  sed "s/^WALG_LIBSODIUM_KEY=.*/WALG_LIBSODIUM_KEY=$bad/" "$WORK/drill.env" > "$WORK/badkey.env"
  if SETTLE_ENV_FILE="$WORK/badkey.env" SETTLE_POSTGRES_IMAGE="$IMAGE" bash "$HERE/../restore-drill.sh" e2e >/dev/null 2>&1; then fail "drill accepted key '$bad'"; fi
done
[ -z "$(docker run --rm --env-file "$WORK/pg.env" "$IMAGE" wal-g backup-list 2>&1 | grep -E 'base_|wal_' || true)" ] || fail "something was uploaded by the guard tests"

echo "e2e: writing 5 entries, then a base backup"
add_entries 1 5
docker run --rm --network "$NET" --user postgres --env-file "$WORK/pg.env" -e SETTLE_ENV=e2e -e PGHOST=postgres \
  -v "$VOL:$DATA:ro" "$IMAGE" settle-backup
docker run --rm --network "$NET" --env-file "$WORK/pg.env" "$IMAGE" wal-g backup-list | grep -q base_ || fail "no base backup listed"

echo "e2e: writing 3 more entries after the backup"
add_entries 6 8
archive_barrier

echo "e2e: restore drill"
out="$(DRILL_MAX_AGE_SECONDS=600 SETTLE_ENV_FILE="$WORK/drill.env" SETTLE_POSTGRES_IMAGE="$IMAGE" bash "$HERE/../restore-drill.sh" e2e 2>&1)" || { echo "$out"; fail "drill exited non-zero"; }
echo "$out"
grep -q '^journal_entries 8$' <<<"$out" || fail "post-backup entries missing (want 8 journal_entries)"
grep -q '^postings 16$' <<<"$out" || fail "want 16 postings"
grep -q '^users 1$' <<<"$out" || fail "want 1 user"
grep -q 'latest restored journal entry: 20' <<<"$out" || fail "latest entry timestamp not printed"
grep -q 'balance-check returned zero rows' <<<"$out" || fail "balance check did not pass"

echo "e2e: the live database was untouched and the drill cleaned up"
[ "$(sql -c 'select count(*) from journal_entries')" = "8" ] || fail "live ledger changed"
[ -z "$(docker ps -a --filter name=settle-drill- -q)$(docker volume ls -q --filter name=settle-drill-)$(docker network ls -q --filter name=settle-drill-)" ] || fail "drill left something behind"

echo "e2e: a stale restore must fail the drill"
if DRILL_MAX_AGE_SECONDS=0 SETTLE_ENV_FILE="$WORK/drill.env" SETTLE_POSTGRES_IMAGE="$IMAGE" bash "$HERE/../restore-drill.sh" e2e >"$WORK/stale.out" 2>&1; then fail "drill passed with a zero age threshold"; fi
grep -q 'older than' "$WORK/stale.out" || fail "stale drill failed for the wrong reason"

echo "e2e: breaking the books must fail the drill"
sql >/dev/null <<'SQL'
begin;
set local session_replication_role = replica;
insert into postings (entry_id, account_key, amount) select id, 'user:u1:available', 7 from journal_entries limit 1;
commit;
SQL
archive_barrier
if SETTLE_ENV_FILE="$WORK/drill.env" SETTLE_POSTGRES_IMAGE="$IMAGE" bash "$HERE/../restore-drill.sh" e2e >"$WORK/bad.out" 2>&1; then
  cat "$WORK/bad.out"; fail "drill passed on a broken ledger"
fi
grep -q 'does not balance' "$WORK/bad.out" || { cat "$WORK/bad.out"; fail "drill failed for the wrong reason"; }
echo "e2e: drill correctly failed on the broken ledger"
