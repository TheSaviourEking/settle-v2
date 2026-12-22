# Settle V2

Get paid by link, in dollars, into a Nigerian bank account. This repo holds the V2 rewrite: a TypeScript pnpm + Turborepo monorepo with a Hono API, a worker, and a Next.js web app. Phase 1 is the first slice: sign up, make a payment link, get paid, share a receipt.

## Stack

TypeScript 5, Hono 4, Next.js 15 and React 19, Drizzle ORM on PostgreSQL 17, zod 3.x (3.25) for validation, Vitest 3 and Playwright.

## Prerequisites

- Node 22 or later
- pnpm 10 (`corepack enable` picks the version from `package.json`)
- Docker (for Postgres 17)

```sh
pnpm install
```

## Run it locally

```sh
pnpm dev
```

This starts Postgres (port 54329), builds and migrates the dev database `settle` (with the fake-provider schema), then starts the api on http://localhost:4000, the worker, and the web app on http://localhost:3000. Everything runs on fakes (`PROVIDERS=fake`), with `NODE_ENV=development`, `SETTLE_ENV=local`, `EMAIL_PROVIDER=fake`, `SMS_PROVIDER=fake` and `ENABLE_TEST_ROUTES=true`. No provider keys are needed. Ctrl-C stops all three.

`pnpm dev` sets throwaway development secrets for you. Other values you export first (see the table below) win, but not the database URLs: the script pins the owner URL (handed only to the migrator) and `DATABASE_APP_URL` to `localhost:54329/settle` and refuses to run against any other host or database.

Postgres runs with `max_connections=300` (see `docker-compose.yml`). If you change that, or anything else in the compose file, recreate the container: `pnpm db:down && pnpm db:up`.

**Safari:** Safari does not accept `Secure` cookies on `http://localhost`, so signing in fails there. Use Chrome or Firefox, or serve dev over https.

To read the sign-in code the fake notifier "sent": `GET http://localhost:3000/api/v1/_test/last-code?contact=<email>` (test routes only).

## Tests

```sh
pnpm turbo build typecheck lint test   # build, types, lint, unit and integration tests (needs `pnpm db:up`)
pnpm depcruise                         # the dependency rule
pnpm test:tools                        # tests of the dependency-cruiser config
pnpm --filter @settle/web e2e          # end to end in Chromium
```

The e2e suite needs Postgres up and Chromium installed once: `pnpm --filter @settle/web exec playwright install chromium`. It builds the api and worker, then starts its own setup step, api, worker and web against a separate database, `settle_e2e`, with fakes and `TRUST_PROXY=true`. Each test context sends its own `x-forwarded-for`, so the real per-IP rate limits stay on. `apps/web/e2e/slice.spec.ts` is the whole first slice in one test.

CI (`.github/workflows/ci.yml`) runs all of the above and uploads the Playwright report when e2e fails.

## Environment

Set in the process environment (copy `.env.example` as a starting point; `.env` is not loaded automatically). The api and worker validate it at start (`packages/config/src/env.ts`) and refuse to run if it is wrong.

| Key | What it does | Required in production |
|---|---|---|
| `NODE_ENV` | Build mode only: `development`, `test` or `production`. No default. No gate reads it. | Yes (`production`) |
| `SETTLE_ENV` | The deployment: `local`, `ci`, `staging` or `production`. No default. Production refuses fake providers, fake or `none` email and SMS, test routes and sandbox keys. | Yes (`production`) |
| `EMAIL_PROVIDER` | `ses`, `zeptomail`, `brevo`, `fake` or `none`. No default. Production refuses `fake` and `none`. Each real one needs its own keys (`SES_*`, `ZEPTOMAIL_*`, `BREVO_API_KEY` + `BREVO_FROM_EMAIL`). | Yes |
| `EMAIL_FALLBACK` | `ses`, `zeptomail`, `brevo` or `none` (default). Must differ from `EMAIL_PROVIDER`. | No |
| `SMS_PROVIDER` | `brevo`, `fake` or `none`. No default. Production refuses `fake` and `none`. `brevo` needs `BREVO_API_KEY`. | Yes |
| `SES_REGION`, `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`, `SES_FROM_EMAIL`, `SES_FROM_NAME`, `SES_CONFIGURATION_SET` | SES sender (an IAM user allowed `ses:SendEmail` only). Region defaults to `eu-west-1`, name to `Settle`. | When SES is used |
| `ZEPTOMAIL_TOKEN`, `ZEPTOMAIL_HOST`, `ZEPTOMAIL_FROM_EMAIL`, `ZEPTOMAIL_FROM_NAME` | ZeptoMail sender. Host defaults to `api.zeptomail.com`. | When ZeptoMail is used |
| `BREVO_API_KEY`, `BREVO_FROM_EMAIL`, `BREVO_FROM_NAME`, `BREVO_SMS_SENDER` | Brevo email and SMS. Name and sender default to `Settle`. | When Brevo is used |
| `PUBLIC_API_URL` | Public base URL of the api **including its path**: `https://{host}/api`, because Caddy serves the api under `/api`. Webhook callback URLs are built from it (`https://{host}/api/v1/hooks/onswitch`). Only a trailing slash is dropped; a query string or fragment is refused. Never loopback with `PROVIDERS=real`. The deploy overrides set it. | Yes when `PROVIDERS=real` |
| `ENABLE_TEST_ROUTES` | Registers `/v1/_test/*` (emit and confirm fake transfers, read sign-in codes). Needs `PROVIDERS=fake`. Refused when `SETTLE_ENV=production`. The e2e suite needs it. | No. Must be `false` or unset |
| `TEST_ROUTES_KEY` | At least 32 characters. On staging, test routes also need it, sent as `x-settle-test-key`. | On staging with test routes |
| `ESCROW_PUBLIC_KEY_PEM` | Base64 of an RSA public key PEM (at least 4096 bits), on one line. | Yes when `PROVIDERS=real` |
| `ESCROW_KEY_ID` | `sha256:` + hex of the SHA-256 of the public key's SPKI DER. Startup checks it matches the PEM. | Yes when `PROVIDERS=real` |
| `PII_KEYS`, `PII_KEY_CURRENT` | `id1:base64key,id2:base64key` (each key 32 bytes) and the id used for new writes. | When PII encryption is on |
| `ALCHEMY_NOTIFY_TOKEN`, `ALCHEMY_WEBHOOK_ID`, `ALCHEMY_SIGNING_KEY` | Chain webhook provider. | Yes when `PROVIDERS=real` |
| `ONSWITCH_STAGING_ACCOUNT` | Must be `true` on staging with `PROVIDERS=real`: attests the key belongs to a separate account. | On staging |
| `SENTRY_DSN` | Error reporting. | No |
| `BASE_SCAN_MAX_BLOCKS` | Most blocks scanned per pass. Default 10000. | No |
| `DATABASE_URL` | Owner connection, used only by the migrator (`migrate`, plus `--with-fakes` to create the fake providers' schema). Never given to the api or worker. | Yes (migrator) |
| `DATABASE_APP_URL` | Connection of the limited app role `settle_app_login` that the api and worker use. It cannot update or delete ledger rows. | Yes |
| `DATABASE_APP_PASSWORD` | Password the migrator sets for that role. It sets the role's password on every run, so rotating it and redeploying rotates the role. The migrator falls back to a known password only when `SETTLE_ENV` is `local` or `ci`; on staging and production it fails if this is unset, is the dev password or is under 24 characters. | Yes |
| `DATABASE_ADMIN_PASSWORD` | Password the migrator sets for the admin service's login `settle_admin_login`, by the same rules as `DATABASE_APP_PASSWORD` (set on every run; a known password only when `SETTLE_ENV` is `local` or `ci`; on staging and production at least 24 characters and not a dev password). It must differ from `DATABASE_APP_PASSWORD`. Only the migrator (owner env) and admin-api (inside its `DATABASE_ADMIN_URL`) hold it; never the api or worker. | Yes (migrator) |
| `CODE_PEPPER` | Secret (at least 32 characters) mixed into stored sign-in codes. Rotating it invalidates unused codes. | Yes |
| `PROVIDERS` | `fake` or `real`: the wallet, bank directory, chain observer, key vault and address watcher. `real` wires the wallet provider, the EVM RPC, the escrow vault and the chain webhook provider, and needs `ONSWITCH_API_KEY`, `EVM_RPC_BASE`, `ESCROW_*`, `ALCHEMY_*`, `BASE_START_BLOCK` and a public `PUBLIC_API_URL`; email and SMS cannot then be `fake`. `fake` needs the fake schema (`migrate --with-fakes`, refused on production). | Yes (`real`) |
| `WEB_ORIGIN` | The web app's public origin, used for origin checks. | Yes |
| `API_PORT` | Port the api listens on. Default 4000. | No |
| `API_ORIGIN` | Where the Next server reaches the api (its `/api/v1/*` rewrite and server-side calls). Default `http://localhost:4000`. | Yes, in the web app's environment |
| `EVM_RPC_BASE` | JSON-RPC URL for Base, used to read deposits. | Yes when `PROVIDERS=real` |
| `ONSWITCH_BASE_URL` | Base URL of the wallet provider's API. | No (has a default) |
| `ONSWITCH_API_KEY` | Provider API key. Also verifies its webhooks. Sandbox keys are refused in every environment. | Yes when `PROVIDERS=real` |
| `CHAIN_HOOK_SECRET` | Shared secret (at least 16 characters) the chain indexer sends in `x-settle-hook` to `/v1/hooks/chain`. Generate with `openssl rand -hex 32`. | Yes |
| `NOT_ME_TOKEN_SECRET` | Secret (at least 32 bytes) the api and worker derive the "It wasn't me" link token from (HMAC of the contact change id). Never logged. Rotating it voids the links already sent. Generate with `openssl rand -hex 32`. Unset outside production means account recovery is off. | Yes on production |
| `BASE_START_BLOCK` | First block the worker scans on a fresh database. At least 1. Required with `PROVIDERS=real` (no default: set it to the current Base block at the first deploy, see `docs/runbooks/server.md`); 1 on fakes. | Yes |
| `TRUST_PROXY` | `true` only behind one proxy that appends to `x-forwarded-for`; the right-most entry is then the client IP for rate limits. Otherwise the socket address is used. See ADR 0008. | Depends on hosting; `true` behind the edge |

## Dependency rule

```
contracts <- domain <- application <- {persistence, adapter-*, fakes} <- apps/*
```

`contracts` imports no workspace package. `ports` may depend only on `contracts`. `domain` and `application` never import `persistence`, `adapter-*`, `fakes` or an app, and `persistence`, `adapter-*` and `fakes` never import an app. `pnpm depcruise` enforces this and fails CI.

Provider names (`onswitch`): only `packages/adapter-onswitch` and the `compose.ts` composition roots import the adapter. The name may also appear in env key names (config, for example `ONSWITCH_API_KEY`) and in the inbound webhook route path (`/v1/hooks/onswitch`), because a provider needs a stable callback URL. It never appears in UI copy or in domain or application code; `tools/providerNames.test.ts` checks `packages/domain`, `packages/application` and `apps/web`. See [ADR 0001](docs/adr/0001-modular-monolith-ports-and-adapters.md).

## Where things are

```
apps/api        Hono API: the only backend for web and mobile; receives hooks
apps/worker     Outbox consumer and chain polling
apps/web        Next.js: app, public pay pages, receipts
packages/       contracts, domain, ports, application, persistence, adapter-*, fakes, ui, config
scripts/dev.sh  What `pnpm dev` runs
```

## Branches

- `main` is production. It only receives promotions from `staging`.
- `staging` is the integration branch, and it deploys to the staging environment. Every feature or phase branch opens its PR against `staging`.
- To promote, open a PR from `staging` into `main`.

CI runs on every PR and on pushes to `main` and `staging`.

## Documents

- Spec: [docs/superpowers/specs/2026-11-16-settle-v2-build-design.md](docs/superpowers/specs/2026-11-16-settle-v2-build-design.md)
- Roadmap: [docs/superpowers/plans/2026-11-16-settle-v2-roadmap.md](docs/superpowers/plans/2026-11-16-settle-v2-roadmap.md)
- Phase 1 plan: [docs/superpowers/plans/2026-11-16-settle-v2-p1-foundation-first-slice.md](docs/superpowers/plans/2026-11-16-settle-v2-p1-foundation-first-slice.md)
- Decisions (ADRs): [docs/adr](docs/adr)
  - [0001 Modular monolith with ports and adapters](docs/adr/0001-modular-monolith-ports-and-adapters.md)
  - [0002 Double-entry ledger](docs/adr/0002-double-entry-ledger.md)
  - [0003 Outbox on Postgres](docs/adr/0003-outbox-on-postgres.md)
  - [0004 Unknown outcomes, no blind retry](docs/adr/0004-unknown-outcomes-no-blind-retry.md)
  - [0005 Sessions and step-up](docs/adr/0005-sessions-opaque-tokens-and-step-up.md)
  - [0006 Key custody](docs/adr/0006-key-custody-kms-escrow.md)
  - [0007 Config in the database](docs/adr/0007-config-in-the-database-versioned.md)
  - [0008 Client IP trust](docs/adr/0008-client-ip-trust.md)
