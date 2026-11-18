# Runbook: deploys

One script, two callers: a person at a terminal and GitHub Actions. `scripts/deploy.sh {staging|production} [ref]`
connects as `deploy`, checks out `ref` on the box (default: the tip of `origin/staging` or `origin/main`), builds
the images there as `settle-{api,worker,web}:{env}-{sha}`, runs the migrator with those images, moves the
`{env}` tag to them only once the migration succeeded, starts the containers and waits for
`https://{host}/api/v1/readyz` (up to 120 s). A failed build or migration exits non-zero, retags nothing and leaves
the previous containers running. A failure after `up -d` started exits 4 and says so: some containers may then
already run the new release. `production` refuses any ref that is not on `origin/main`.

Prerequisite: the box is set up ([server.md](server.md)), including **Start Caddy** (server.md, step 8): deploy.sh
polls readyz through it.

## Escrow before the first production deploy

Production refuses to start without `ESCROW_PUBLIC_KEY_PEM` and `ESCROW_KEY_ID`. Run the key ceremony in
[escrow-exit.md](escrow-exit.md) first, and put the two values in `env/production.env` (and `env/staging.env`).

## First deploy

1. Start Caddy on the box if it is not running yet (server.md, step 8). Bootstrap created both networks, so it
   starts with neither environment deployed.
2. From your own machine (needs `ssh deploy@host` to work, and the two hosts):

   ```sh
   export STAGING_HOST=staging.settleme.cash PROD_HOST=v2.settleme.cash
   scripts/deploy.sh staging
   scripts/deploy.sh production        # only after staging is green and the ref is on main
   ```

   Check `https://{host}/api/v1/readyz` answers `{"ok":true}`.
3. **Take the first base backup now**, on the box, once per environment, so a base backup exists before the first
   restore drill (the nightly timer would otherwise make the first one only at 02:15 or 02:30 UTC):

   ```sh
   systemctl start settle-backup-staging        # as root; settle-backup-production after its first deploy
   systemctl status settle-backup-staging --no-pager   # "status=0/SUCCESS"
   ```

   The `deploy` user has no sudo. As `deploy`, run what the unit runs instead (same result):
   `cd /srv/settle/staging/repo/deploy && SETTLE_TAG=staging docker compose -f compose.yml -f compose.staging.yml --profile tools run --rm backup`.

Use `DEPLOY_DRY_RUN=1 scripts/deploy.sh staging` to print the commands without running them. `DEPLOY_SSH_OPTS`
adds ssh options (for example `-i ~/.ssh/settle_deploy`).

The migrator runs as a one-off container (`--profile tools run --rm migrate`) with the owner URL. The api and worker
never hold the owner URL. Its arguments come from `MIGRATE_ARGS` in the host's `deploy/.env`, which deploy.sh
validates and passes through:

- **staging**: empty means `--with-fakes` (the fake schema, while staging runs `PROVIDERS=fake`). When staging moves
  to `PROVIDERS=real`, set `MIGRATE_ARGS=--no-fakes` in `/srv/settle/staging/repo/deploy/.env` and deploy: the
  migrator then stops creating the fake schema (an existing one is left in place, unused).
- **production**: leave it empty. deploy.sh refuses `--with-fakes` there, and so does the migrator.

## Staging smoke test

After every staging deploy:

```sh
E2E_BASE_URL=https://staging.settleme.cash TEST_ROUTES_KEY=<the staging key> pnpm e2e:smoke
```

It signs up `smoke_{timestamp}`, creates a link, simulates a deposit on the fake chain, checks the receipt and
checks `/api/v1/_debug/ip`. Smoke accounts use the reserved address `smoke-{timestamp}@smoke.settle.test`: when test routes are on and `SETTLE_ENV` is not production, the api delivers mail to that domain to the fake notifier (so `last-code` can read it) and never to a real provider. Every other address still goes through the real email and SMS providers, so staging keeps them. The test routes answer 404, not 401, without header `x-settle-test-key`. It refuses a host that
contains neither `staging` nor `localhost`.

**After every Caddy change**, also confirm the edge replaces a forged `x-forwarded-for` (ADR 0008):

```sh
curl -s https://staging.settleme.cash/api/v1/_debug/ip \
  -H "x-settle-test-key: $TEST_ROUTES_KEY" -H "x-forwarded-for: 6.6.6.6"
```

`bucket` must be your own address, never `6.6.6.6`. (The smoke test makes the same check.)

## CI deploys

`.github/workflows/deploy.yml` runs the same script: a push to `staging` deploys staging and then runs the smoke
test; a push to `main` deploys production, behind the GitHub environment `production`, which needs a reviewer.

- **GitHub Actions billing is currently broken, so this workflow does not run yet.** Deploy by hand until it is
  fixed. The workflow is written and pinned but untested end to end.
- Create environments `staging` and `production`. Secrets on each: `DEPLOY_SSH_KEY` (a key that only `deploy`
  accepts), `DEPLOY_KNOWN_HOSTS` (the box's host key line, verified against the provider console), and the host
  (`STAGING_HOST` or `PROD_HOST`). On staging also `TEST_ROUTES_KEY`. On production turn on **Required reviewers**.
- Every action is pinned to a full commit SHA. Update them on purpose, and keep the comment with the version.

## Promotion

Staging first, then production:

1. Merge work into `staging`; the deploy and the smoke test run.
2. Open a pull request `staging` to `main`. Merge it when staging has been green and checked by hand.
3. The push to `main` deploys production (a reviewer approves in GitHub, or run the script by hand).

## Rollback

```sh
scripts/deploy.sh production <previous sha>
```

The previous sha is on `main`, so the refusal does not apply. Images are rebuilt from that commit.

**Migrations are forward-only and additive-first**, so the previous code runs on the newer schema. This is a
rule for every migration:

- Add columns and tables (nullable or defaulted) and deploy the code that uses them. Never drop or rename in the
  same release.
- Remove a column or table only in a later release, after no deployed code reads it.
- Never edit an applied migration; write a new one.
- A change that old code cannot survive (a constraint it would violate) must be split into two releases.

If a release has to be undone and its migration cannot be (a data fix), restore instead: [restore.md](restore.md).

## When a deploy fails

- **Build or migration failed**: the previous containers are still running and the `{env}` tags were not moved;
  fix and deploy again. The checkout is put back where it was.
- **Failed after `up -d` started (exit 4)**: some containers may already run the new release. On the box, run
  `docker compose -f compose.yml -f compose.{env}.yml ps` to see what is up, then deploy again or roll back.
- **Not ready after 120 s**: the new containers are up but unhealthy. On the box:
  `cd /srv/settle/{env}/repo/deploy && docker compose -f compose.yml -f compose.{env}.yml logs --tail 100 api worker`.
  Roll back as above if it is not a quick fix.
- Old images accumulate (each deploy keeps a `{env}-{sha}` tag for rollback). Both environments share this box,
  so a blanket `docker image prune -a` can remove the other environment's rollback images (and any image no running
  container uses). Prune with a filter instead: `docker image prune -a --filter until=720h`, or remove old
  `settle-*:{env}-{sha}` tags of one environment by hand.
