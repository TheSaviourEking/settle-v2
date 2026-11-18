# Runbook: backups, restore and the monthly drill

Postgres runs in a container on the box. Every WAL segment is shipped to Cloudflare R2 (`settle-backups`)
within `archive_timeout` (60 s), encrypted with libsodium (`WALG_LIBSODIUM_KEY`), and a nightly base backup
(02:15 and 02:30 UTC, systemd timers `settle-backup-{environment}`) keeps the newest 14 full backups. Losing the
box costs seconds of data, not a day. Without `WALG_LIBSODIUM_KEY` nothing can be restored: keep it in the
password manager as well as the owner env file.

Monitoring: each run checks in to Sentry as `pg-backup-{environment}`. A missed or failed check-in is the alarm.

## Disaster recovery onto a fresh box

1. **Bootstrap** the new box and clone the checkouts ([server.md](server.md), steps 1 to 4). Restore
   `deploy/.env` and every `env/*.env` file (both per environment) from the password manager, where
   [server.md](server.md), step 7 put them. The owner env file holds the WAL-G settings and key, the owner and app
   passwords; the app env file holds `PII_KEYS` and `CODE_PEPPER`. Without these entries nothing below works.
2. **Build the postgres image** without starting anything:
   `cd /srv/settle/{env}/repo/deploy && SETTLE_TAG={env} docker compose -f compose.yml -f compose.{env}.yml build postgres`.
3. **Fetch the latest base backup** into an empty volume (the volume name is `settle-{env}_pgdata`):

   ```sh
   docker volume create settle-{env}_pgdata
   docker run --rm --user postgres --env-file env/{env}.owner.env \
     -v settle-{env}_pgdata:/var/lib/postgresql/data settle-postgres:{env} \
     bash -euc 'wal-g backup-fetch /var/lib/postgresql/data LATEST
       touch /var/lib/postgresql/data/recovery.signal
       echo "restore_command = '"'"'wal-g wal-fetch %f %p'"'"'" >> /var/lib/postgresql/data/postgresql.auto.conf
       chmod 0700 /var/lib/postgresql/data'
   ```

   With no `recovery_target`, recovery replays every archived segment to the latest point, then promotes.
4. **Start postgres alone** and wait for recovery to finish: `docker compose ... up -d postgres`, then
   `docker compose ... exec postgres psql -U <owner> -d <db> -Atc 'select pg_is_in_recovery()'` until it prints `f`.
5. **Balance check**, before anything else connects:

   ```sh
   docker compose ... exec -T postgres psql -X -v ON_ERROR_STOP=1 -U <owner> -d <db> -At \
     < ../deploy/postgres/balance-check.sql
   ```

   It must print **no rows**. Rows mean the ledger does not balance: stop and escalate; do not start the app.
6. **Start the rest**: start Caddy ([server.md](server.md), step 8), point DNS at the new box, then
   `scripts/deploy.sh {env}` (it runs the migrator, which is a no-op on an up-to-date schema, and polls readyz
   through Caddy).
7. Check `readyz`, run the smoke test on staging, and note the incident.

The first WAL segment archived by the new server goes to the same prefix: new server, same history. If the old
box might still be running, shut it down first, so two servers never archive into one prefix.

## The monthly drill

Proves the newest backup restores and the ledger balances, without touching the live database. Run it once a month,
on the box, per environment:

```sh
cd /srv/settle/production/repo
deploy/postgres/restore-drill.sh production
```

It restores with `settle-postgres:{env}`, the image every deploy of that environment builds (so the environment must
have been deployed on this box at least once; `SETTLE_POSTGRES_IMAGE` overrides it). It fetches the latest base
backup into a throwaway container on its own network and volume, with archiving off,
replays WAL, prints row counts, checks that the newest journal entry is recent, and runs `balance-check.sql`. It
exits 0 only if that returns zero rows, and removes everything it made on every exit path.

- **Staging that has been idle for more than 48 hours fails the freshness check** (no new journal entry). The
  staging drill sets a longer limit: `DRILL_MAX_AGE_SECONDS=604800 deploy/postgres/restore-drill.sh staging`.
- Record each run (date, environment, result) in the drill log of your choice. A failing drill is an incident,
  not a retry.
- The rehearsal against MinIO runs in CI (`pnpm backup:e2e`) whenever `deploy/postgres/**` changes.

## Restoring from a logical dump (pg_dump)

Prefer WAL-G: it restores the whole cluster consistently. If you must load a `pg_dump`:

- The 0008 entry-txid and deferred balance triggers **fire on COPY**, so a plain restore into the live schema
  can fail or, worse, run against a half-loaded ledger.
- Use `pg_restore --disable-triggers` (superuser, the owner login) **only from a consistent dump** (one taken
  with `pg_dump` in a single snapshot, never assembled table by table). Disabling triggers skips the checks, so the
  dump itself must already balance.
- Immediately afterwards run `balance-check.sql` (above). Any row means the restore is not trustworthy: drop it
  and start again from a base backup.
- Re-enable nothing by hand: `--disable-triggers` only suspends them for the load.
