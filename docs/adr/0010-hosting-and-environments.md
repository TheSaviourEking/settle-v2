# ADR 0010: Hosting and environments

Status: accepted for Phase 2. Covers decisions D5 to D9 and D12 to D14 of the Phase 2 plan.

## Context

Phase 1 ran on a laptop. Production needs a host, a staging copy, backups and a repeatable deploy, on a budget that
rules out managed Postgres and Vercel Pro (Vercel Hobby forbids commercial use). The app has a long-running worker
(the outbox and the poller), which suits a server better than functions.

## Decisions

- **One self-managed VPS, and its single point of failure is accepted.** At least 2 vCPU, 4 GB RAM and 80 GB disk in
  an EU region, running Docker Compose. Staging and production are separate compose projects (`settle-staging`,
  `settle-production`), each with its own Postgres container and volume, env files and subdomain. One box is a single
  point of failure and the budget accepts that at current volume: continuous off-box WAL archiving bounds the data
  loss to seconds, and the rebuild is scripted (`bootstrap.sh`, `restore.md`). The images are host-agnostic, so moving
  later is a new compose target. The worker stays one long-running process per environment; compose restarts it, each
  loop writes a heartbeat and `/readyz` reports stale loops.
- **`SETTLE_ENV` separates the deployment from `NODE_ENV`.** Values: `local`, `ci`, `staging`, `production`.
  `NODE_ENV` is the build mode only, so staging runs production builds on fakes. The production gates key off
  `SETTLE_ENV=production`: test routes are refused, a sandbox OnSwitch key is refused, escrow is required. On staging
  the test routes also need `x-settle-test-key`, and answer 404 without it.
- **Providers are chosen per capability, by environment variable.** `PROVIDERS` (`fake` or `real`) covers the
  wallet, banks, observer and watcher. Email has a primary and a fallback that must differ: Amazon SES (the ideal,
  once it grants production access), ZeptoMail and Brevo, defaulting to ZeptoMail with Brevo as fallback until SES is
  approved. SMS goes through Brevo. Marketing email is separate and comes later. Each adapter returns `Outcome`
  with a 10 s deadline, and a failure of the primary email resends through the fallback. Where test routes are on and `SETTLE_ENV` is not production, recipients at the reserved domain `@smoke.settle.test` are delivered to the fake notifier only (never to a real provider), so staging smoke tests read their sign-in codes while staging keeps real email and SMS for everyone else.
- **Caddy is the single edge.** It is the only service that publishes ports (80 and 443), terminates TLS with
  automatic certificates and replaces any client-sent `X-Forwarded-For` with the real peer address (it never has
  `trusted_proxies`), which makes the right-most-XFF rule of ADR 0008 correct. `/api/*` goes straight to the api
  with the prefix stripped. One Caddy serves both environments through per-environment upstream aliases.
- **Postgres runs in a container on the box, backed up off-box with WAL-G.** WAL is archived continuously and a base
  backup runs nightly to S3-compatible storage (Cloudflare R2), encrypted with libsodium, keeping 14 full backups.
  A scripted restore drill restores into a scratch container and runs the ledger balance check. Postgres listens only
  on the internal network. The api and worker hold the app login only; the owner URL and the backup credentials live in
  a separate owner env file read by postgres, the migrator and the backup job. (The plan said Postgres 16; the
  image is 17.)
- **Deploys are a script over SSH.** `scripts/deploy.sh` connects as the non-root `deploy` user, builds on the box,
  runs the migrator before starting new code, then `up -d` and waits for `/readyz`. A failure before `up` leaves the
  old containers running. Production deploys only what is on `main`. GitHub Actions runs the same script on pushes to
  `staging` and `main` once Actions billing is fixed. Migrations are forward-only and additive-first, so rollback is
  a redeploy of the previous commit.
- **Staging runs on fakes until a separate OnSwitch account exists.** Staging is `PROVIDERS=fake` with the fake chain
  and wallet, so it can exercise the whole flow without moving real money. The OnSwitch staging account is requested;
  until it exists, staging cannot test the real wallet provider, and a sandbox key is never used in its place.
- **Escrow is an offline key now, KMS later.** Wallet keys are sealed under an offline RSA-4096 public key; the
  private half never touches a server (`escrow-exit.md`). The app can insert envelopes and never read them. KMS is the
  upgrade path and re-wraps only the small data key of each envelope.

## Consequences

- A box failure means downtime (hours, to rebuild and restore) but not data loss beyond seconds.
- Building on the box uses its CPU for a minute or two per deploy. A registry is a later change inside the script.
- Docker group membership of `deploy` is root-equivalent; the deploy key is guarded as a root key.
- Staging cannot prove the real wallet integration. That check waits for the separate OnSwitch account.
- Base images are pinned by tag in the repository; pin them by digest before the first production deploy.
- Production uses a temporary host (such as `v2.settleme.cash`) because V1 keeps `settleme.cash` until the Phase 10
  cutover.
