#!/usr/bin/env bash
# archive_command wrapper: ships one WAL segment, but never in plaintext. A non-zero exit makes Postgres
# keep the segment and retry, so a missing or malformed key stalls archiving instead of leaking data.
set -euo pipefail
settle-require-key
exec wal-g wal-push "$1"
