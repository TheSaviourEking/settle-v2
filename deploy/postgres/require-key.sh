#!/usr/bin/env bash
# Exits non-zero unless WALG_LIBSODIUM_KEY is exactly 64 hex characters. WAL-G uploads in plaintext when
# the key is unset, so nothing that can upload runs without this passing.
set -euo pipefail
: "${WALG_LIBSODIUM_KEY:?WALG_LIBSODIUM_KEY is required: refusing to ship backups unencrypted}"
re='^[0-9a-fA-F]{64}$'
[[ "$WALG_LIBSODIUM_KEY" =~ $re ]] || { echo "WALG_LIBSODIUM_KEY must be exactly 64 hex characters" >&2; exit 1; }
