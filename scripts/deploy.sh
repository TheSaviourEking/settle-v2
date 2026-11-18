#!/usr/bin/env bash
# Deploy one environment to its host over SSH (ADR 0010).
#   scripts/deploy.sh {staging|production} [ref]
#
# ref is a commit, tag or branch; the default is the tip of origin/staging or origin/main. Production
# refuses any ref that is not on origin/main. The host builds its own images from its own checkout
# (/srv/settle/{environment}/repo), then:  build -> migrate -> up -d -> poll /api/v1/readyz (120 s).
# Nothing is recreated until the build and the migration have both succeeded, so a failure in either
# leaves the previous containers running and exits non-zero.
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

PREVIOUS="$(git rev-parse HEAD)"
UP=0
# If the build or the migration fails, put the checkout back so the tree matches what is running.
trap 'rc=$?; if [ "$rc" -ne 0 ] && [ "$UP" -eq 0 ]; then git checkout --quiet --detach "$PREVIOUS" || true; echo "deploy: failed before anything was recreated; the previous containers are still running" >&2; fi' EXIT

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
export SETTLE_TAG="$ENVIRONMENT"
WEB_SENTRY_DSN_BUILD="$(sed -n 's/^WEB_SENTRY_DSN=//p' deploy/.env | head -1)"

docker build -f apps/api/Dockerfile -t "settle-api:$SETTLE_TAG" -t "settle-api:$SETTLE_TAG-$SHORT" .
docker build -f apps/worker/Dockerfile -t "settle-worker:$SETTLE_TAG" -t "settle-worker:$SETTLE_TAG-$SHORT" .
docker build -f apps/web/Dockerfile --build-arg "NEXT_PUBLIC_SETTLE_ENV=$ENVIRONMENT" --build-arg "NEXT_PUBLIC_SENTRY_DSN=$WEB_SENTRY_DSN_BUILD" -t "settle-web:$SETTLE_TAG" -t "settle-web:$SETTLE_TAG-$SHORT" .

cd deploy
docker compose -f compose.yml -f compose.$ENVIRONMENT.yml build postgres
# Migrations first, with the owner connection (the staging override also creates the fake schema). A failure stops here.
docker compose -f compose.yml -f compose.$ENVIRONMENT.yml --profile tools run --rm migrate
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
  255) die "could not reach $SSH_TARGET over ssh (exit 255). Nothing was changed." 255 ;;
  *) die "the build or migration failed (exit $rc); the previous containers are still running" "$rc" ;;
esac

url="https://$HOST/api/v1/readyz"
echo "deploy: waiting for $url (up to ${READY_TIMEOUT}s)"
deadline=$((SECONDS + READY_TIMEOUT))
until curl -fsS --max-time 5 -o /dev/null "$url" 2>/dev/null; do
  [ "$SECONDS" -lt "$deadline" ] || die "not ready after ${READY_TIMEOUT}s. Check 'docker compose logs' on the host, or roll back: scripts/deploy.sh $ENVIRONMENT <previous sha>"
  sleep 3
done
echo "deploy: $ENVIRONMENT is ready"
