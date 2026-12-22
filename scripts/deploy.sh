#!/usr/bin/env bash
# Deploy one environment to its host over SSH (ADR 0010).
#   scripts/deploy.sh {staging|production} [ref]
#
# ref is a commit, tag or branch; the default is the tip of origin/staging or origin/main. Production
# refuses any ref that is not on origin/main. The host builds its own images from its own checkout
# (/srv/settle/{environment}/repo), then:  build {env}-{sha} -> migrate -> tag {env} -> up -d -> poll
# /api/v1/readyz (120 s). Nothing is recreated or retagged until the build and the migration have both
# succeeded, so a failure in either leaves the previous containers running and exits non-zero. A failure
# after `up -d` started exits 4 and says so. MIGRATE_ARGS in the host's deploy/.env (staging: default
# --with-fakes; --no-fakes once staging runs PROVIDERS=real) is passed to the migrator.
#
# Environment:
#   STAGING_HOST / PROD_HOST   the public host of the environment (required; also the SSH host)
#   DEPLOY_SSH_TARGET          override the SSH target (default deploy@{host})
#   DEPLOY_SSH_OPTS            extra ssh options, e.g. "-i ~/.ssh/settle_deploy"
#   DEPLOY_READY_TIMEOUT       seconds to wait for readyz (default 120)
#   DEPLOY_DRY_RUN=1           print what would run, run nothing
# No secret is read or printed here: the host's own env files hold them.
set -euo pipefail

usage() { echo "usage: scripts/deploy.sh {staging|production} [ref]" >&2; exit 2; }
die() { echo "deploy: $*" >&2; exit "${2:-1}"; }

ENVIRONMENT="${1:-}"
case "$ENVIRONMENT" in
  staging) HOST="${STAGING_HOST:-}"; HOST_VAR=STAGING_HOST; DEFAULT_REF="origin/staging" ;;
  production) HOST="${PROD_HOST:-}"; HOST_VAR=PROD_HOST; DEFAULT_REF="origin/main" ;;
  *) usage ;;
esac
[ "$#" -le 2 ] || usage
REF="${2:-$DEFAULT_REF}"
# A ref is a plain name or hash: never an option, never anything the remote shell could interpret.
[[ "$REF" =~ ^[A-Za-z0-9][A-Za-z0-9._/@-]*$ ]] || die "bad ref '$REF'" 2
[ -n "$HOST" ] || die "set $HOST_VAR to the public host of $ENVIRONMENT" 2
[[ "$HOST" =~ ^[A-Za-z0-9.-]+$ ]] || die "bad host in $HOST_VAR" 2

SSH_TARGET="${DEPLOY_SSH_TARGET:-deploy@$HOST}"
[[ "$SSH_TARGET" =~ ^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$ ]] || die "bad DEPLOY_SSH_TARGET" 2
READY_TIMEOUT="${DEPLOY_READY_TIMEOUT:-120}"
DRY="${DEPLOY_DRY_RUN:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Local guard, so a bad production ref fails before any connection. The host checks again on its own clone.
# A bare branch name means the fetched origin/<name>, never a stale local branch.
local_ref="$REF"
git -C "$ROOT" rev-parse --verify --quiet "origin/$REF^{commit}" >/dev/null && local_ref="origin/$REF"
if [ "$ENVIRONMENT" = production ] && git -C "$ROOT" rev-parse --verify --quiet "$local_ref^{commit}" >/dev/null; then
  sha="$(git -C "$ROOT" rev-parse "$local_ref^{commit}")"
  git -C "$ROOT" merge-base --is-ancestor "$sha" origin/main \
    || die "refusing: $REF is not on origin/main, and production deploys only what is on main" 3
fi

# Runs on the host as the deploy user (stdin of `bash -s`). $1 environment, $2 ref.
remote_script() {
  cat <<'REMOTE'
set -euo pipefail
ENVIRONMENT="$1"
REF="$2"
cd "/srv/settle/$ENVIRONMENT/repo"

# Preflight, before anything is fetched or built: what the customer app's address and the admin console (admin-api
# and Caddy's admin hosts) need on the host. Compose would otherwise fail late, at `run migrate`, on the missing env file.
# A value as Compose reads it, for this check: CR dropped (a CRLF file), an inline comment and the surrounding blanks
# cut, then one pair of matching quotes removed, so KEY="" and KEY='' count as empty.
env_host() {
  local v
  v="$(sed -n "s/^$1=//p" deploy/.env 2>/dev/null | head -1 | tr -d '\r' | sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')"
  case "$v" in \"*\") v="${v#\"}"; v="${v%\"}" ;; \'*\') v="${v#\'}"; v="${v%\'}" ;; esac
  printf '%s' "$v"
}
missing=()
[ -f "deploy/env/$ENVIRONMENT.admin.env" ] || missing+=("deploy/env/$ENVIRONMENT.admin.env (copy deploy/env/$ENVIRONMENT.admin.env.example and fill it in)")
for key in PROD_APP_HOST STAGING_APP_HOST PROD_ADMIN_HOST STAGING_ADMIN_HOST; do
  [ -n "$(env_host "$key")" ] || missing+=("$key in deploy/.env")
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "deploy: refusing before anything was fetched or built; this host still needs:" >&2
  for m in "${missing[@]}"; do echo "deploy:   - $m" >&2; done
  echo "deploy: see docs/runbooks/admin.md and docs/runbooks/deploy.md. Nothing was changed." >&2
  exit 2
fi

PREVIOUS="$(git rev-parse HEAD)"
UP=0
# Before `up -d`: put the checkout back so the tree matches what is running; nothing was recreated.
# After `up -d` started: containers may already be on the new release, so say so and exit 4.
on_exit() {
  rc=$?
  [ "$rc" -ne 0 ] || return 0
  if [ "$UP" -eq 0 ]; then
    git checkout --quiet --detach "$PREVIOUS" || true
    echo "deploy: failed before anything was recreated; the previous containers are still running" >&2
  else
    echo "deploy: failed after up -d had started: some containers may already run the new release. Check 'docker compose ps'; redeploy or roll back." >&2
    exit 4
  fi
}
trap on_exit EXIT

git fetch --prune origin
# A bare branch name means the fetched origin/<name>: local branches on the host are never moved by fetch.
TARGET="$REF"
if git rev-parse --verify --quiet "origin/$REF^{commit}" >/dev/null; then TARGET="origin/$REF"; fi
SHA="$(git rev-parse --verify "$TARGET^{commit}")"
echo "deploy: $REF resolves to $TARGET"
if [ "$ENVIRONMENT" = production ]; then
  git merge-base --is-ancestor "$SHA" origin/main || { echo "deploy: refusing: $REF is not on origin/main" >&2; exit 3; }
fi
git checkout --detach "$SHA"
SHORT="$(git rev-parse --short=12 "$SHA")"
echo "deploy: $ENVIRONMENT at $SHORT"

# One tag per environment: staging and production share the box and must never share an image name.
# postgres (and the backup timer) use {env}. The app images are built as {env}-{sha} only; {env} moves
# to them after the migration succeeded, so a failed deploy never leaves {env} on unmigrated code.
export SETTLE_TAG="$ENVIRONMENT"
export SETTLE_APP_TAG="${ENVIRONMENT}-${SHORT}"
dotenv() { sed -n "s/^$1=//p" deploy/.env 2>/dev/null | head -1; }
WEB_SENTRY_DSN_BUILD="$(dotenv WEB_SENTRY_DSN)"
# Migrator arguments: staging defaults to --with-fakes (PROVIDERS=fake); --no-fakes once it runs PROVIDERS=real.
MIGRATE_ARGS="$(dotenv MIGRATE_ARGS)"
if [ "$ENVIRONMENT" = staging ]; then MIGRATE_ARGS="${MIGRATE_ARGS:---with-fakes}"; fi
case "$MIGRATE_ARGS" in
  "" | --with-fakes | --no-fakes) ;;
  *) echo "deploy: MIGRATE_ARGS in deploy/.env must be empty, --with-fakes or --no-fakes" >&2; exit 2 ;;
esac
if [ "$ENVIRONMENT" = production ] && [ "$MIGRATE_ARGS" = --with-fakes ]; then
  echo "deploy: refusing MIGRATE_ARGS=--with-fakes on production" >&2; exit 2
fi
export MIGRATE_ARGS
echo "deploy: migrate args: ${MIGRATE_ARGS:-(none)}"

docker build -f apps/api/Dockerfile -t "settle-api:$SETTLE_APP_TAG" .
docker build -f apps/worker/Dockerfile -t "settle-worker:$SETTLE_APP_TAG" .
docker build -f apps/web/Dockerfile --build-arg "NEXT_PUBLIC_SETTLE_ENV=$ENVIRONMENT" --build-arg "NEXT_PUBLIC_SENTRY_DSN=$WEB_SENTRY_DSN_BUILD" -t "settle-web:$SETTLE_APP_TAG" .

cd deploy
# The environment's network is external (deploy/compose.{env}.yml); bootstrap creates it, this covers older boxes.
docker network inspect "settle-$ENVIRONMENT" >/dev/null 2>&1 || docker network create "settle-$ENVIRONMENT" >/dev/null
docker compose -f compose.yml -f compose.$ENVIRONMENT.yml build postgres
# Migrations first, with the owner connection and the new {env}-{sha} worker image. A failure stops here.
# `</dev/null`: `compose run` attaches stdin, and stdin here is the rest of this script (bash -s), so without it
# the container swallows every line below and the deploy ends, exit 0, with nothing started.
docker compose -f compose.yml -f compose.$ENVIRONMENT.yml --profile tools run --rm migrate </dev/null
for app in api worker web; do docker tag "settle-$app:$SETTLE_APP_TAG" "settle-$app:$ENVIRONMENT"; done
export SETTLE_APP_TAG="$ENVIRONMENT"
UP=1
docker compose -f compose.yml -f compose.$ENVIRONMENT.yml up -d
docker compose -f compose.yml -f compose.$ENVIRONMENT.yml ps
REMOTE
}

ssh_opts=()
# shellcheck disable=SC2206  # word splitting of DEPLOY_SSH_OPTS is intended
[ -z "${DEPLOY_SSH_OPTS:-}" ] || ssh_opts=(${DEPLOY_SSH_OPTS})

if [ -n "$DRY" ]; then
  echo "+ ssh ${ssh_opts[@]+${ssh_opts[*]}} -o BatchMode=yes $SSH_TARGET bash -s -- $ENVIRONMENT $REF"
  if [ "$ENVIRONMENT" = production ]; then echo "+ (host) git merge-base --is-ancestor <sha> origin/main"; fi
  remote_script | sed "s/\$ENVIRONMENT/$ENVIRONMENT/g; s/^/+   /"
  echo "+ poll https://$HOST/api/v1/readyz every 3s for up to ${READY_TIMEOUT}s"
  exit 0
fi

echo "deploy: $ENVIRONMENT -> $SSH_TARGET (ref $REF)"
rc=0
remote_script | ssh ${ssh_opts[@]+"${ssh_opts[@]}"} -o BatchMode=yes "$SSH_TARGET" bash -s -- "$ENVIRONMENT" "$REF" || rc=$?
case "$rc" in
  0) ;;
  3) die "the host refused: $REF is not on origin/main. Nothing was changed." 3 ;;
  4) die "the deploy failed after \`up -d\` had started: some containers may already run the new release. Check 'docker compose ps' on the host, then redeploy or roll back: scripts/deploy.sh $ENVIRONMENT <previous sha>" 4 ;;
  255) die "could not reach $SSH_TARGET over ssh (exit 255). Nothing was changed." 255 ;;
  *) die "the build or migration failed, or the host refused a setting (exit $rc); the previous containers are still running" "$rc" ;;
esac

url="https://$HOST/api/v1/readyz"
echo "deploy: waiting for $url (up to ${READY_TIMEOUT}s)"
deadline=$((SECONDS + READY_TIMEOUT))
until curl -fsS --max-time 5 -o /dev/null "$url" 2>/dev/null; do
  [ "$SECONDS" -lt "$deadline" ] || die "not ready after ${READY_TIMEOUT}s. Check 'docker compose logs' on the host, or roll back: scripts/deploy.sh $ENVIRONMENT <previous sha>"
  sleep 3
done
echo "deploy: $ENVIRONMENT is ready"
