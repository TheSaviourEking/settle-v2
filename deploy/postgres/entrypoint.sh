#!/usr/bin/env bash
# Refuses to start a server with archiving on and no valid encryption key; otherwise defers to the
# stock postgres entrypoint.
set -euo pipefail
for arg in "$@"; do
  if [ "$arg" = "archive_mode=on" ]; then
    settle-require-key || { echo "refusing to start: archive_mode=on without a valid WALG_LIBSODIUM_KEY" >&2; exit 1; }
  fi
done
exec docker-entrypoint.sh "$@"
