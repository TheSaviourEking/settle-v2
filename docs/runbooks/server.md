# Runbook: the server

One VPS runs both environments (ADR 0010): Caddy on 80 and 443, and one compose project per environment
(`settle-staging`, `settle-production`), each with its own Postgres container, volume and env files.
This page takes you from nothing to a box that is ready for the first deploy
([deploy.md](deploy.md)).

## 1. Choose and create the VPS

- 2 vCPU, 4 GB RAM, 80 GB disk, an EU region, **Ubuntu 24.04**. About $8 a month. Examples: Hetzner
  CX22 or CX32, a DigitalOcean 4 GB droplet.
- Add your SSH public key at creation. Bootstrap copies root's key to the `deploy` user, and from then on
  there is no password and no root login.
- Turn on the provider's backups or snapshots if they cost little. They are not the backup (WAL-G is) but
  they make a rebuild faster.
- Note the box's IPv4 (and IPv6) address.

## 2. DNS

Create A records (and AAAA if the box has IPv6), TTL 300, **before** the first deploy, because Caddy gets
its certificates from Let's Encrypt on the first request:

| Host | Points at | Used for |
|---|---|---|
| `v2-staging.settleme.cash` | the box | staging (V1's staging plan claims `staging.settleme.cash`) |
| `v2-staging-app.settleme.cash` | the box | the staging customer app |
| `v2-staging-admin.settleme.cash` | the box | the staging admin console |
| `v2.settleme.cash` (temporary) | the box | production, until the cutover |
| `app.settleme.cash` | the box | the production customer app (sign-in and everything behind it) |
| `admin.settleme.cash` | the box | the production admin console |
| `settleme.cash` | stays on V1 | moves to the box only at the Phase 10 launch |

The admin hosts are the passkeys' RP id: create them before the Caddy start or reload that adds them, and never
rename them casually (every admin passkey is bound to its host; a new name means inviting every admin again). DNS
only, no proxy, so Caddy can get its certificate.

**Until January, V2 staging runs on the Dallas V1 box**, behind V1's own Caddy, not on a box built from this page.
There, never run `deploy/bootstrap.sh` or V2's Caddy; the staging hosts' blocks are added by hand to V1's Caddyfile
([admin.md](admin.md), section 2). `deploy/Caddyfile`'s staging blocks go live when V2 moves to its own box; the host
names stay, so staging passkeys survive the move.

V1 keeps `settleme.cash` until the Phase 10 cutover, so production runs on a temporary host such as
`v2.settleme.cash`. At the cutover: add `settleme.cash` to `PROD_HOST` in `deploy/.env`, recreate Caddy,
point the A record at the box. The smoke test refuses any host without `staging` or `localhost` in it, so it
never touches production.

The sender's mail records (SPF, DKIM, DMARC) are in [messages.md](messages.md), section 2. There is no marketing email. If
there ever is, it gets a separate subdomain (`news.settleme.cash`), which is not set up.

## 3. Run bootstrap (once, as root)

```sh
ssh root@<box>
apt-get update && apt-get install -y git
git clone <repo url> /root/settle-bootstrap && cd /root/settle-bootstrap
DEPLOY_SSH_PUBKEY="<your public key line>" bash deploy/bootstrap.sh
```

It is safe to run again. A box bootstrapped before Phase 2's final fix must re-run `deploy/bootstrap.sh` so the `settle-production` network exists. It:

1. creates the `deploy` user with SSH keys only (and refuses to go on if there is no key);
2. sets `PasswordAuthentication no` and `PermitRootLogin no` (in `/etc/ssh/sshd_config.d/10-settle-hardening.conf`);
3. opens ufw for 22, 80 and 443 only;
4. installs `unattended-upgrades`, `fail2ban` and Docker Engine with the compose plugin, with bounded container logs;
5. creates `/srv/settle/staging` and `/srv/settle/production`, mode 700, owned by `deploy`, and the Docker
   networks `settle-staging` and `settle-production` (Caddy joins both, so it can start before any deploy);
6. installs and starts `settle-backup-staging.timer` and `settle-backup-production.timer` (02:15 and 02:30 UTC).

Before you close the root session, open a **second** terminal and check `ssh deploy@<box> docker ps` works.

Things to know:

- Root login is off. If you lose the deploy key, recover through the provider's web console.
- Membership of the `docker` group is root-equivalent on this box. Guard the deploy key like a root key.
- Docker publishes ports around ufw. That is fine only because **Caddy is the only service with a `ports:`
  entry** (checked by `tools/deploy.test.ts`). Never add one to another service.
- `unattended-upgrades` does not reboot. Kernel updates apply after a manual `reboot` (containers come back by
  themselves: `restart: unless-stopped`).
- Keep Postgres's `log_statement` at its default (`none`). The migrator sends a SCRAM verifier, not the
  plaintext, for the app login password, but under `log_statement=ddl` or `all` that verifier would land in the
  server log.

## 4. Clone the repository for each environment

As `deploy`, one checkout per environment (a deploy key with read-only access is enough):

```sh
ssh deploy@<box>
git clone <repo url> /srv/settle/staging/repo
git clone <repo url> /srv/settle/production/repo
```

`deploy.sh` moves each checkout to the commit it deploys (staging: `origin/staging`, production: `origin/main`).

## 5. Create the R2 bucket and keys

In Cloudflare: R2, create a bucket named `settle-backups` (EU jurisdiction if offered). Under R2 API tokens,
create one token with **Object Read & Write** limited to that bucket. Keep the access key id, the secret and
the account's S3 endpoint (`https://<account id>.r2.cloudflarestorage.com`). The prefixes are
`s3://settle-backups/staging` and `s3://settle-backups/production`.

Generate each environment's encryption key on a machine you trust, and store it in your password manager as well
as the owner env file (**without it the backups cannot be read**):

```sh
openssl rand -hex 32     # 64 hex characters, one per environment
```

## 6. Fill in the env files

On the box, in each checkout's `deploy/` directory. All are mode 600, never committed; the `.example` files list
**names only**.

```sh
cd /srv/settle/staging/repo/deploy
cp .env.example .env
cp env/staging.env.example env/staging.env
cp env/staging.owner.env.example env/staging.owner.env
cp env/staging.admin.env.example env/staging.admin.env
chmod 600 .env env/*.env
```

`deploy/.env` (interpolation for compose and Caddy; give both checkouts the same six hosts). `scripts/deploy.sh`
refuses to start, before it fetches or builds anything, when an app or admin host is missing here or
`env/{environment}.admin.env` does not exist:

| Name | Value |
|---|---|
| `STAGING_HOST` | `v2-staging.settleme.cash` |
| `PROD_HOST` | `v2.settleme.cash` |
| `STAGING_APP_HOST` | `v2-staging-app.settleme.cash` |
| `PROD_APP_HOST` | `app.settleme.cash` |
| `STAGING_ADMIN_HOST` | `v2-staging-admin.settleme.cash` |
| `PROD_ADMIN_HOST` | `admin.settleme.cash` |
| `WEB_SENTRY_DSN` | the web project's DSN (optional) |
| `SETTLE_TAG` | leave empty (deploy.sh and the backup timers set it) |
| `MIGRATE_ARGS` | staging only: empty (means `--with-fakes`, the fake schema for `PROVIDERS=fake`); set `--no-fakes` once staging runs `PROVIDERS=real`. Production leaves it empty and refuses `--with-fakes`. |

`env/{environment}.env` (api and worker; no owner connection, no backup keys):

| Group | Names |
|---|---|
| Providers | `PROVIDERS`, `EMAIL_PROVIDER`, `EMAIL_FALLBACK`, `SMS_PROVIDER` |
| Database | `DATABASE_APP_URL` (the app login, never the owner; template below) |
| Secrets | `CODE_PEPPER`, `CHAIN_HOOK_SECRET`, `NOT_ME_TOKEN_SECRET` (required on production; unset, recovery is off), `PII_KEYS`, `PII_KEY_CURRENT` |
| Chain | `BASE_START_BLOCK` (required with `PROVIDERS=real`, see below), `EVM_RPC_BASE`, `ALCHEMY_NOTIFY_TOKEN`, `ALCHEMY_WEBHOOK_ID`, `ALCHEMY_SIGNING_KEY` |
| Wallet | `ONSWITCH_API_KEY`, `ONSWITCH_STAGING_ACCOUNT` |
| Identity checks | `KYC_API_KEY`, `KYC_APP_ID`: the identity provider's live secret key and app id, filled in on the server by the founder. Both or neither: with either empty, identity checks and person screening fail closed (no tier is raised) and the api and worker each log `kyc.unconfigured` at boot. |
| Escrow | `ESCROW_PUBLIC_KEY_PEM`, `ESCROW_KEY_ID` (from the key ceremony: [escrow-exit.md](escrow-exit.md)) |
| Email and SMS | `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`, `SES_FROM_EMAIL`, `ZEPTOMAIL_TOKEN`, `ZEPTOMAIL_FROM_EMAIL`, `BREVO_API_KEY`, `BREVO_FROM_EMAIL`: which to fill and how to check them, [messages.md](messages.md), section 3 |
| Optional overrides | `ZEPTOMAIL_HOST` (EU-region ZeptoMail accounts use `api.zeptomail.eu`), `SES_REGION`, `SES_CONFIGURATION_SET`, `SES_FROM_NAME`, `ZEPTOMAIL_FROM_NAME`, `BREVO_FROM_NAME`, `BREVO_SMS_SENDER`, `BASE_SCAN_MAX_BLOCKS`. Left empty, each takes its default. |
| Browser push | `WEB_PUSH_PUBLIC_KEY`, `WEB_PUSH_PRIVATE_KEY` (secret), `WEB_PUSH_SUBJECT`: all three or none. With none, push is off and the settings page hides it. Make the pair on the server with the command in [messages.md](messages.md), section 9 (it prints neither key), one per environment; changing it stops every device's notifications until the app is next opened on that device, which turns them on again. The api serves the public key to the web app, so the web image needs no setting. |
| Monitoring | `SENTRY_DSN` |
| Staging only | `ENABLE_TEST_ROUTES=true`, `TEST_ROUTES_KEY` (at least 32 random characters) |

`env/{environment}.admin.env` (admin-api only; never the api's or worker's file, and never `DATABASE_APP_URL`):

| Group | Names |
|---|---|
| Database | `DATABASE_ADMIN_URL` (the admin login, template below) |
| The console | `ADMIN_ORIGIN` (`https://{admin host}`), `ADMIN_RP_ID` (the admin host itself, exactly: not a parent domain), `ADMIN_API_PORT` (optional, default 4001; Caddy proxies to 4001) |
| Secrets | `PII_KEYS`, `PII_KEY_CURRENT` (the same values as `env/{environment}.env`: the console reads sealed data) |
| Email | `EMAIL_PROVIDER`, `EMAIL_FALLBACK` and that provider's keys, as in `env/{environment}.env` (invites go out by email) |
| Monitoring | `SENTRY_DSN` (the alert rule: [admin.md](admin.md), section 1) |

`env/{environment}.owner.env` (read only by postgres, migrate and backup):

| Group | Names |
|---|---|
| Owner login | `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `DATABASE_URL`, `DATABASE_APP_PASSWORD`, `DATABASE_ADMIN_PASSWORD` |
| WAL-G | `WALG_S3_PREFIX`, `AWS_ENDPOINT`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `WALG_LIBSODIUM_KEY` (64 hex), `WALG_COMPRESSION_METHOD=zstd` |
| Monitoring | `SENTRY_DSN` (enables the backup cron check-in) |

The database URLs (the host is always `postgres`, the service name on the environment's network):

```sh
# env/{environment}.owner.env: the owner, for the migrator only
DATABASE_URL=postgres://<POSTGRES_USER>:<POSTGRES_PASSWORD>@postgres:5432/<POSTGRES_DB>
# env/{environment}.env: the app login the api and worker use
DATABASE_APP_URL=postgres://settle_app_login:<DATABASE_APP_PASSWORD>@postgres:5432/<POSTGRES_DB>
# admin-api's env file only: the admin login (never on the api or worker)
DATABASE_ADMIN_URL=postgres://settle_admin_login:<DATABASE_ADMIN_PASSWORD>@postgres:5432/<POSTGRES_DB>
```

- `DATABASE_APP_PASSWORD` (owner file) and the password inside `DATABASE_APP_URL` (app file) **must be the same
  string**: the migrator sets the login's password from the first, the api and worker log in with the second. It
  must be at least 24 printable-ASCII characters and not the development password. Use one that needs no URL
  escaping, for example `openssl rand -hex 24`. The same goes for `POSTGRES_PASSWORD` inside `DATABASE_URL`.
- `DATABASE_ADMIN_PASSWORD` (owner file) and the password inside `DATABASE_ADMIN_URL` (admin-api's file) follow the
  same rule: the same string in both, at least 24 printable-ASCII characters, not a development password, generated
  the same way (`openssl rand -hex 24`). It must **differ** from `DATABASE_APP_PASSWORD`: the migrator refuses equal
  passwords, so a leaked api credential never opens the admin role. **`migrate` now requires it**: without it the
  one-off refuses to run on staging and production, before applying anything. Rotating it: [admin.md](admin.md),
  section 8.
- **`BASE_START_BLOCK`** is required with `PROVIDERS=real` and has no default there (a default would scan Base from
  its genesis). At the first deploy of an environment, set it to the current Base block, read from the Alchemy RPC
  without printing the URL (it carries the key):

  ```sh
  RPC="$(sed -n 's/^EVM_RPC_BASE=//p' env/production.env)"
  curl -fsS -X POST "$RPC" -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' \
    | sed -E 's/.*"result":"(0x[0-9a-fA-F]+)".*/\1/' | xargs printf '%d\n'
  ```

  Put the decimal it prints in `BASE_START_BLOCK`. It only matters on a fresh database (the worker then keeps its
  own cursor), so never change it later. Staging on `PROVIDERS=fake` can leave it empty.

Notes:

- **Staging** is `PROVIDERS=fake` until OnSwitch gives us a separate staging account, but keeps its real
  `EMAIL_PROVIDER`/`SMS_PROVIDER`. The smoke test signs up `@smoke.settle.test` addresses, which the api delivers
  to the fake notifier only (test routes on, not production); real addresses use the real providers.
- **Production**: `PROVIDERS=real`, real email, no test routes (they are refused there). A sandbox OnSwitch key
  is refused in every environment.
- `POSTGRES_PASSWORD` is applied only when the cluster is first created. Changing it in the file later does
  not change the database's password; pick it once.
- **Sentry cron monitors**: the nightly backup checks in as `pg-backup-staging` and `pg-backup-production`.
  Create both monitors in Sentry (schedule: daily, 02:15 and 02:30 UTC, with a margin of a few hours), or a
  missing backup raises no alarm.

### Memory budget

Each service has a `mem_limit` (`deploy/compose.yml`); a service over it is killed and restarted, never the box.

| Service | Limit, per environment |
|---|---|
| postgres | 1g |
| api | 512m |
| worker | 512m |
| admin-api | 192m |
| web | 768m |
| caddy (shared, once per box) | 128m |

One environment's ceilings add up to about 2.9 GB, so both on a 4 GB box overcommit on paper: the limits are
ceilings, and staging idles far below them. Watch `docker stats --no-stream` after a deploy, and move staging to its
own box before production carries real load.

## 7. Store every env file in the password manager

Before the first deploy, copy **all seven files** into the password manager, one entry each, and update the entry
whenever a file changes: `deploy/.env`, and for each environment `env/{environment}.env`,
`env/{environment}.owner.env` and `env/{environment}.admin.env`. Several values exist nowhere else and cannot be recovered if the box is lost:

- `PII_KEYS` (bank account numbers are encrypted under them: lose them and those numbers are gone);
- `CODE_PEPPER`, `CHAIN_HOOK_SECRET`, `NOT_ME_TOKEN_SECRET` (losing it voids every "It wasn't me" link already sent), `TEST_ROUTES_KEY`;
- `POSTGRES_PASSWORD`, `DATABASE_APP_PASSWORD` and `DATABASE_ADMIN_PASSWORD` (the restored cluster keeps the owner
  password it was created with);
- `WALG_LIBSODIUM_KEY` and the R2 keys (without them no backup can be read: disaster recovery starts here).

Disaster recovery ([restore.md](restore.md)) restores these files from the password manager first.

The api and the worker must hold the same `NOT_ME_TOKEN_SECRET`. The first to start stores an HMAC fingerprint of it
in `secret_fingerprints` (never the secret); a process started with a different value refuses to start with
"NOT_ME_TOKEN_SECRET differs from the one another Settle process (api or worker) started with". Fix the env file, not
the table. To rotate the secret on purpose (every link already sent stops working): stop the api and the worker,
`delete from secret_fingerprints where name = 'not_me_token'` as the owner, set the new value in both, start both.

## 8. Start Caddy

Bootstrap created both Docker networks (`settle-staging`, `settle-production`), so Caddy starts now, **before the
first deploy** (deploy.sh polls `https://{host}/api/v1/readyz` through it) and with only staging deployed. From the
production checkout, once its `deploy/.env` has all six hosts (the Caddy compose refuses to start without
any one of them), and once their DNS records point at the box (step 2):

```sh
cd /srv/settle/production/repo/deploy/caddy
docker compose --env-file ../.env up -d
```

Until an environment is deployed, its host answers 502; that is expected. Certificates are issued on the first
request, so DNS (step 2) must already point at the box.

After any Caddyfile change reaches `main`, check it loads and routes in the right order (deploy.md, "After every Caddy
change"), run `docker compose --env-file ../.env up -d --force-recreate` there (a single-file bind mount does not
follow a replaced file), then the `/_debug/ip` and `/admin` checks in [deploy.md](deploy.md).

## 9. Provider callbacks

Set these once the host answers on HTTPS:

| Provider | Callback URL |
|---|---|
| OnSwitch | `https://{host}/api/v1/hooks/onswitch` |
| Alchemy (Address Activity webhook, one per environment) | `https://{host}/api/v1/hooks/alchemy` |

`{host}` is `v2-staging.settleme.cash` or `v2.settleme.cash` (production, until the cutover). The api registers the
OnSwitch URL on every wallet it creates, from `PUBLIC_API_URL` (`https://{host}/api`, set by the compose override).
Webhooks are hints only: the poller still finds every deposit.

## 10. Pin the base images before the first production deploy

The Dockerfiles and compose files name base images by tag. Before the first production deploy, pin each by
digest (`image@sha256:...`) so a rebuild cannot silently pick up a different image: `node:24-slim` (api, worker,
web), `postgres:17.12` (`deploy/postgres/Dockerfile`), `caddy:2.10.2` and MinIO (the backup e2e). Find a digest
with `docker buildx imagetools inspect <image>:<tag>`. Update on purpose, with a deploy to staging first.

## 11. The admin console

After the first deploy that includes Phase 6: the first Owner (`pnpm ops:admin:invite`), a second admin, and the
Sentry alert rule, as in [admin.md](admin.md).

Next: the first deploy ([deploy.md](deploy.md)).
