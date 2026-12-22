#!/usr/bin/env bash
# Local development: Postgres, migrations, then api (4000), worker and web (3000), all on fakes.
# Uses the dev database `settle` (the e2e suite has its own, `settle_e2e`). Ctrl-C stops everything.
set -euo pipefail
cd "$(dirname "$0")/.."

export NODE_ENV=development
export SETTLE_ENV=local
export EMAIL_PROVIDER=fake
export SMS_PROVIDER=fake
export ENABLE_TEST_ROUTES=true
export PROVIDERS=fake
# Pinned, never inherited: this script migrates whatever OWNER_URL points at, so a stray
# DATABASE_URL export must not be able to aim it at another database.
export DATABASE_APP_PASSWORD="${DATABASE_APP_PASSWORD:-settle_app}"
# The owner URL goes to the migrator only; the api and worker get the app connection.
OWNER_URL="postgres://settle:settle@localhost:54329/settle"
unset DATABASE_URL
export DATABASE_APP_URL="postgres://settle_app_login:${DATABASE_APP_PASSWORD}@localhost:54329/settle"
for u in "$OWNER_URL" "$DATABASE_APP_URL"; do
  hostdb="${u#*@}"; host="${hostdb%%[:/]*}"; db="${hostdb##*/}"
  if { [ "$host" != localhost ] && [ "$host" != 127.0.0.1 ]; } || [ "$db" != settle ]; then
    echo "dev: refusing to run: database must be localhost/settle, got $host/$db" >&2
    exit 1
  fi
done
# Throwaway development secrets. Never reuse them anywhere real.
export CODE_PEPPER="${CODE_PEPPER:-dev-code-pepper-0123456789abcdefghij}"
export CHAIN_HOOK_SECRET="${CHAIN_HOOK_SECRET:-dev-chain-hook-secret-0123456789}"
export NOT_ME_TOKEN_SECRET="${NOT_ME_TOKEN_SECRET:-dev-not-me-token-secret-0123456789abc}"
export BASE_START_BLOCK="${BASE_START_BLOCK:-1}"
# One address by default. For the site and the app on two, as deployed: WEB_ORIGIN=http://app.localhost:3000 SITE_ORIGIN=http://site.localhost:3000 pnpm dev
export WEB_ORIGIN="${WEB_ORIGIN:-http://localhost:3000}"
export SITE_ORIGIN="${SITE_ORIGIN:-$WEB_ORIGIN}"
export API_PORT="${API_PORT:-4000}"
export API_ORIGIN="${API_ORIGIN:-http://localhost:${API_PORT}}"
export NEXT_TELEMETRY_DISABLED=1

pids=()
stopping=0
stop() {
  [ "$stopping" = 1 ] && return
  stopping=1
  trap '' INT TERM
  echo
  echo "dev: stopping"
  # Each service runs in its own process group (set -m), so this reaches their children too.
  for p in "${pids[@]:-}"; do [ -n "$p" ] && kill -TERM -- "-$p" 2>/dev/null || true; done
  for p in "${pids[@]:-}"; do [ -n "$p" ] && wait "$p" 2>/dev/null || true; done
}
trap stop INT TERM EXIT

echo "dev: starting Postgres"
pnpm db:up

echo "dev: building"
pnpm turbo build --filter=@settle/api --filter=@settle/worker --filter=@settle/ui --filter=@settle/persistence --filter=@settle/fakes

echo "dev: migrating the dev database (settle), with the fake schema"
DATABASE_URL="$OWNER_URL" node packages/persistence/dist/migrate-cli.js --with-fakes

set -m
(cd apps/api && exec node dist/main.js) & pids+=("$!")
(cd apps/worker && exec node dist/main.js) & pids+=("$!")
(cd apps/web && exec pnpm exec next dev --port 3000) & pids+=("$!")
set +m

echo "dev: api http://localhost:${API_PORT}  web http://localhost:3000  (Ctrl-C to stop)"
# Exit as soon as any service dies, then the trap stops the rest.
# (A polling loop: macOS ships bash 3.2, which has no `wait -n`.)
while :; do
  for p in "${pids[@]}"; do
    [ "$stopping" = 1 ] && exit 0
    kill -0 "$p" 2>/dev/null || { [ "$stopping" = 1 ] && exit 0; echo "dev: a service exited"; exit 1; }
  done
  sleep 1
done
