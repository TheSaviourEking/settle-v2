# Settle V2 Phase 2: Production Footing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the Phase 1 slice on real infrastructure, and safely: real OnSwitch wallets with keys escrowed under an offline key, real sign-in codes (SES, ZeptoMail and Brevo email, Brevo SMS), Alchemy address webhooks as hints, Sentry with redaction, and staging and production on one self-managed server with backed-up Postgres.

**Architecture:** Same modular monolith. New capabilities arrive as ports with their own adapter packages:
- `KeyVault`, which exists, gets a real envelope-escrow adapter.
- `Notifier`, which exists, gets ZeptoMail and Brevo adapters behind a router.
- `AddressWatcher` is a new port, with an Alchemy adapter.
- `ErrorReporter` is a new port, with a Sentry adapter.

**Everything runs on one self-managed Linux server (about $8 a month) under Docker Compose:**
- Caddy, which terminates TLS and is the only public port
- `web` (`next start`)
- `api` (Hono)
- `worker` (the long-running loop)
- Postgres 16

Caddy routes `/api/*` straight to the api and everything else to web. Staging and production are two compose projects on the same box, each with its own database, secrets and subdomain. Postgres is backed up off the box continuously, and the restore is rehearsed. Only the composition roots name a vendor.

**Tech Stack:** As Phase 1 (TypeScript, pnpm 10, Turborepo, Hono, Next.js 15.5, Postgres 16, Drizzle, postgres.js, zod, vitest, Playwright). New:
- `node:crypto` for the escrow envelope and field encryption (no new crypto dependency)
- `@aws-sdk/client-sesv2` for the Amazon SES email adapter
- `@sentry/node` for api and worker, and `@sentry/nextjs` for web
- Docker Compose, Caddy 2, and WAL-G (Postgres backups to S3-compatible storage)
- `viem`, used only to derive an address from a key at escrow time; `@settle/adapter-evm` uses it already, so check before adding it

**Spec:** [docs/superpowers/specs/2026-11-16-settle-v2-build-design.md](../specs/2026-11-16-settle-v2-build-design.md). Also read:
- [roadmap row 2](2026-11-16-settle-v2-roadmap.md)
- the Phase 1 carry-over doc: [2026-11-16-settle-v2-p1-decisions-and-carryover.md](2026-11-16-settle-v2-p1-decisions-and-carryover.md). Every Phase 2 item deferred there is assigned below.

**Branching:** work on `p2-production-footing`, cut from `staging`, and open the PR against `staging`. `main` is production and only receives promotions from `staging`.

## Decisions made for this phase (controller calls; the founder can overturn them)

| # | Decision | Why | Cost if wrong |
|---|---|---|---|
| D1 | **Escrow is envelope encryption under an offline RSA-4096 public key.** The app encrypts each key locally: an AES-256-GCM data key wraps the secret, and RSA-OAEP-SHA256 wraps that data key using the escrow public key, pinned in config as PEM. The **private half never touches any server**. It is generated on an offline machine, encrypted with a passphrase, and kept as three copies: two USB drives in different places, plus a paper backup of the passphrase-encrypted key. The app holds no decrypt capability. Ciphertext goes to schema `escrow`, where `settle_app` may INSERT and never SELECT. A break-glass CLI, run on the offline machine, decrypts with the private key file. `ESCROW_KEY_ID` is the public key's SHA-256 fingerprint. | Meets ADR 0006 and anti-goal "a private key is readable by application code" at zero cost. The founder can't fund KMS now. | No decrypt audit log, and the exit depends on keeping the copies safe. Moving to KMS later re-wraps only each envelope's small data key, in a one-time batch on the offline machine; wallet keys are never decrypted for it. The stored format is versioned (`v1`). |
| D2 | **Before escrowing, the vault adapter checks that the key derives the wallet's EVM address**, and rejects with `ESCROW_KEY_MISMATCH` if not. | The app can never read escrow back, so a wrong key would only be discovered at the exit, too late. | One extra derivation per signup. |
| D3 | **Transactional email goes through a routed notifier with a configurable primary and fallback.** The adapters are **Amazon SES** (the ideal: cheapest and most reliable, enabled once SES grants production access), **ZeptoMail** and **Brevo**. The default until SES is approved is ZeptoMail first, with Brevo as fallback. Once SES is approved it becomes SES first, with ZeptoMail as fallback. **SMS goes through Brevo.** On email, if the primary returns `unknown` or a provider-unavailable rejection, the same message is resent through the fallback. The copy is ours, from templates in `@settle/contracts`. **Marketing email stays separate.** It goes through Brevo campaigns from its own subdomain (`news.settleme.cash`), so it can never hurt the deliverability of sign-in codes. It needs consent and unsubscribe handling, so it lands in Phase 9 (comms), not here. | ZeptoMail is transactional-only. SES is the long-term choice. A duplicate sign-in email is harmless, since it carries the same code. | One adapter per vendor, and the choice is env-only. |
| D4 | **AddressWatcher and chain webhooks use Alchemy** (Notify "Address Activity"), and the Base RPC is Alchemy too. | One vendor for RPC and address webhooks. Webhooks stay hints only (§15.3). | A new adapter; the poller still finds every deposit. |
| D5 | **Hosting is one self-managed VPS** with at least 2 vCPU, 4 GB RAM and 80 GB disk, in an EU region (for example a Hetzner CX22/CX32 or a DigitalOcean 4 GB droplet). It runs Docker Compose with Caddy, web, api, worker and Postgres 16. Staging and production are separate compose projects (`settle-staging`, `settle-prod`), each with its own Postgres container and volume, secrets file and subdomain. Only Caddy publishes ports (80 and 443); every other service is on an internal Docker network. | Fits the budget. The founder ruled out Vercel Pro and Neon, and Vercel Hobby forbids commercial use. A long-running host suits the worker (§14). | One box is a single point of failure, and the budget accepts that at current volume. Off-box backups (D13) bound data loss. Images are host-agnostic, so moving off later is a new compose target. |
| D6 | **`SETTLE_ENV` (`local`, `ci`, `staging`, `production`) separates the deployment from `NODE_ENV`, which becomes build mode only.** The production gates key off `SETTLE_ENV=production`. | Staging must run `NODE_ENV=production` builds on fakes, which today's gate forbids. | An env rename. |
| D7 | **Providers are chosen per capability:**<br>• `PROVIDERS` (`fake`, `real`): wallet, banks, observer and watcher<br>• `EMAIL_PROVIDER` (`ses`, `zeptomail`, `brevo`, `fake`, `none`)<br>• `EMAIL_FALLBACK` (`ses`, `zeptomail`, `brevo`, `none`), which must differ from the primary<br>• `SMS_PROVIDER` (`brevo`, `fake`, `none`)<br>Staging is `PROVIDERS=fake` with real email and SMS until a separate OnSwitch account exists (§15.1). | A staging site on fakes still needs real sign-in codes. | More knobs. |
| D8 | **Test routes off production:** allowed when `SETTLE_ENV` ≠ `production`. On `staging` they also need header `x-settle-test-key` matching `TEST_ROUTES_KEY` (min 32 characters). | Staging is public, and `/_test/last-code` would otherwise hand out sign-in codes. | One more secret. |
| D9 | **Caddy is the single edge (ADR 0008 rule 1).** Caddy's `reverse_proxy` replaces any client-sent `X-Forwarded-For` with the real peer address, unless `trusted_proxies` is set (it never is), so the existing right-most-XFF rule (`TRUST_PROXY=true`) is correct as is. Browser and mobile both reach `https://{host}/api/v1/*`, which Caddy routes straight to the api (no Next hop). The Next rewrite stays only for `next dev`. | No proxy chain, so no forgery. The api and web containers are unreachable except through Caddy (rule 2). | Confirm on staging with `/v1/_debug/ip` (Task 15). |
| D10 | **Wallet label becomes `settle-{userId}`**, and the OnSwitch adapter looks the wallet up by name before creating one. If it finds one, it re-fetches the key with `/wallet/export`. | `/wallet/create` has no idempotency, so a timed-out create would leave an orphan wallet holding a key we don't have. This closes the "cross-process wallet.provision duplication" deferral. | A recorded-shape test, plus a staging check once a separate account exists. |
| D11 | **Bank account numbers are encrypted at rest** (AES-256-GCM, key from `PII_KEYS`, with a key id for rotation), with an HMAC blind index for equality lookups and `last4` for display. The migration refuses a non-empty table, because nothing is deployed yet and dev databases are recreated. | Carry-over T10 deferral; Phase 5 needs per-number lookups. | Rewriting rows if real data existed, but none does. |
| D12 | **The worker stays one long-running process per environment.** `docker compose` restarts it on failure. Each loop writes a heartbeat row, and the api's `/readyz` reports stale loops. | A server makes this the simplest correct option, with the Phase 1 outbox unchanged. | — |
| D13 | **Postgres 16 runs in a container on the same box, backed up off-box with WAL-G.** WAL is archived continuously, and a base backup runs nightly to S3-compatible object storage (Cloudflare R2 by default: free egress, and a free tier that covers this size). Backups are encrypted with libsodium (`WALG_LIBSODIUM_KEY`). Retention: 14 daily base backups. A scripted restore drill restores into a scratch container and runs the ledger balance check. Postgres listens only on the internal network. | Self-hosting money data without tested backups is not acceptable. With WAL archiving, losing the box costs at most seconds of data, not a day. | R2 is the only extra cost, and it should stay $0 at this size. Any S3-compatible store works by changing four variables. |
| D14 | **Deploys are a script over SSH:** `scripts/deploy.sh {staging,production}` connects as the non-root `deploy` user. It runs `git fetch` and a checkout of the branch's commit, `docker compose build`, the `migrate` one-off container (owner URL), then `docker compose up -d`, then waits for `/readyz`. GitHub Actions runs the same script on pushes to `staging` and `main` once Actions billing is fixed; until then the founder or I run it by hand. | Nothing to pay for, and one path for manual and CI deploys. Migrations always run before new code starts. | Building on the box uses its CPU for a minute or two per deploy. Moving to a registry later is a change inside the script. |

## Global Constraints

- The dependency rule (`contracts ← domain ← application ← {persistence, adapters/*} ← apps/*`) stays enforced by dependency-cruiser. New adapters are infrastructure packages named `@settle/adapter-<name>`.
- A provider name may appear only in its adapter package, in config env key names, in its webhook route path, and in the composition roots (ruling S9). `tools/providerNames.test.ts` gains `zeptomail`, `brevo`, `alchemy` and `sentry` for `packages/domain`, `packages/application` and `apps/web`. The exceptions in `apps/web`: `instrumentation*.ts`, and `sentry.*.config.ts` may name Sentry, and `next.config.ts` may call `withSentryConfig`.
- Every adapter call returns `Outcome` (`ok`, `rejected`, `unknown`) with a deadline of 10 s. A provider's own message text never crosses the port; rejections use scrubbed codes (the carry-over T13 V2 requirement).
- No secret value is ever logged, echoed, put in a URL, or committed. That covers keys, tokens, codes, PEMs, API keys and account numbers. `.env.example` lists names only.
- No test or tool calls a live provider. Contract tests replay recorded or documented shapes. A sandbox OnSwitch key is refused in **every** environment (§15.1).
- Amounts cross ports as integer minor units (USD micro-units).
- Use test-driven development: a failing test before code, for every task.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A wallet create that times out but succeeded at OnSwitch.** The retry must adopt that wallet, never create a second one, and escrow its key exactly once (Task 5, test `adopts an existing wallet by name after a timed-out create`).
2. **An escrowed key that is wrong or corrupt.** It is rejected at write time, before the wallet is stored, and the break-glass tool proves an escrowed key re-derives its stored address (Tasks 4 and 12, tests `rejects a key that does not derive the wallet address` and `verify reports match without printing the key`).
3. **A webhook replayed, re-serialised or carrying many activities for one transaction.** Signature checks run over raw bytes (a whitespace change fails), and one transaction gives one hint key (Task 7, test `one hint per tx hash; re-serialised body fails signature`).
4. **The notification provider is down during sign-in.** The user sees the calm `PROVIDER_UNAVAILABLE` copy, the code is never logged, and no code is left valid (Task 6, test `a failed send leaves no usable code`).
5. **A client that sends its own `X-Forwarded-For` to pick a rate-limit bucket, or reaches a container directly.** Caddy replaces the header, so the bucket is the real peer. No service but Caddy publishes a port. The compose stack is checked by `tools/deploy.test.ts`. (Tasks 9 and 13, tests `/_debug/ip returns the right-most XFF bucket` and `only the Caddy stack publishes ports`.)

---

### Task 1: Environment v2: SETTLE_ENV, per-capability providers, fail-closed gates

**Files:**
- Modify: `packages/config/src/env.ts`, `packages/config/src/env.test.ts`, `.env.example`, `README.md` (Environment table)
- Modify: `packages/persistence/src/migrate-cli.ts`, `packages/persistence/src/appPassword.ts` (+ test)
- Modify: every `env.nodeEnv === "production"` gate in `apps/api`, `apps/worker`, `packages/fakes` (grep), switched to `env.settleEnv`

**Interfaces:**
- Produces: `Env` gains these fields:
  - `settleEnv: "local" | "ci" | "staging" | "production"`
  - `email: { primary: "ses" | "zeptomail" | "brevo" | "fake" | "none"; fallback: "ses" | "zeptomail" | "brevo" | "none" }`
  - `ses: { region: string; accessKeyId: string; secretAccessKey: string; fromEmail: string; fromName: string; configurationSet: string | undefined } | undefined`
  - `sms: "brevo" | "fake" | "none"`
  - `zeptomail: { token: string; host: string; fromEmail: string; fromName: string } | undefined`
  - `publicApiOrigin: string` (used to build webhook callback URLs)
  - `testRoutesKey: string | undefined`
  - `escrow: { publicKeyPem: string; keyId: string } | undefined`
  - `piiKeys: { current: string; keys: Record<string, Buffer> }` (each key 32 bytes)
  - `brevo: { apiKey: string; fromEmail: string | undefined; fromName: string; smsSender: string } | undefined`
  - `alchemy: { notifyToken: string; webhookId: string; signingKey: string } | undefined`
  - `sentryDsn: string | undefined`
  - `baseScanMaxBlocks: bigint` (default `10000n`)
- The `nodeEnv` field stays, and only means build mode.

New env keys:
- `SETTLE_ENV`: required, no default.
- `EMAIL_PROVIDER` and `SMS_PROVIDER`: required, no default. `EMAIL_FALLBACK`: default `none`.
- `SES_REGION` (default `eu-west-1`), `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY` (an IAM user allowed `ses:SendEmail` only), `SES_FROM_EMAIL`, `SES_FROM_NAME` (default `Settle`), `SES_CONFIGURATION_SET` (optional)
- `ZEPTOMAIL_TOKEN`, `ZEPTOMAIL_HOST` (default `api.zeptomail.com`), `ZEPTOMAIL_FROM_EMAIL`, `ZEPTOMAIL_FROM_NAME` (default `Settle`)
- `DATABASE_URL` (owner): becomes optional for the api and worker at runtime; the migrator still requires it.
- `PUBLIC_API_ORIGIN`
- `TEST_ROUTES_KEY`
- `ESCROW_PUBLIC_KEY_PEM`: base64 of the PEM, so it fits on one line.
- `ESCROW_KEY_ID`: the escrow public key's fingerprint (`sha256:` + hex of its DER), recorded with each envelope. At startup, `loadEnv` checks that it matches the PEM.
- `PII_KEYS`: `id1:base64key,id2:base64key`.
- `PII_KEY_CURRENT`
- `BREVO_API_KEY`, `BREVO_FROM_EMAIL`, `BREVO_FROM_NAME` (default `Settle`), `BREVO_SMS_SENDER` (default `Settle`)
- `ALCHEMY_NOTIFY_TOKEN`, `ALCHEMY_WEBHOOK_ID`, `ALCHEMY_SIGNING_KEY`
- `SENTRY_DSN`
- `BASE_SCAN_MAX_BLOCKS`

- [ ] **Step 1: Write failing tests** in `env.test.ts`, one `it` per rule. Each asserts that `loadEnv` throws an error naming the variable:
  - `SETTLE_ENV=production` with `PROVIDERS=fake` → `PROVIDERS`.
  - `SETTLE_ENV=production` with `EMAIL_PROVIDER` or `SMS_PROVIDER` set to `fake` or `none` → the variable is named.
  - `SETTLE_ENV=production` with `ENABLE_TEST_ROUTES=true` → `ENABLE_TEST_ROUTES`.
  - `SETTLE_ENV=staging`, `ENABLE_TEST_ROUTES=true` and `TEST_ROUTES_KEY` shorter than 32 characters → `TEST_ROUTES_KEY`.
  - `ONSWITCH_API_KEY=sandbox_x` in **any** `SETTLE_ENV` → `ONSWITCH_API_KEY`.
  - `PROVIDERS=real` missing any of `ONSWITCH_API_KEY`, `EVM_RPC_BASE`, `ESCROW_PUBLIC_KEY_PEM`, `ESCROW_KEY_ID`, `ALCHEMY_*` or `PUBLIC_API_ORIGIN` → **all** missing names in one error.
  - `EMAIL_PROVIDER=zeptomail` missing `ZEPTOMAIL_TOKEN` or `ZEPTOMAIL_FROM_EMAIL` → both named.
  - SES used for email (as primary or fallback) missing `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY` or `SES_FROM_EMAIL` → named.
  - `EMAIL_FALLBACK` equal to `EMAIL_PROVIDER` → named.
  - `ESCROW_KEY_ID` that doesn't match the PEM's fingerprint → named.
  - Brevo used for email (as primary or fallback) missing `BREVO_API_KEY` or `BREVO_FROM_EMAIL` → named.
  - `SMS_PROVIDER=brevo` missing `BREVO_API_KEY` → named.
  - `PII_KEYS` with a key that doesn't decode to 32 bytes, or `PII_KEY_CURRENT` not present in `PII_KEYS` → named.
  - `ESCROW_PUBLIC_KEY_PEM` that isn't an RSA public key of at least 4096 bits → named.
  - `SETTLE_ENV=staging`, `PROVIDERS=real` and `ONSWITCH_STAGING_ACCOUNT` not equal to `true` → named. This is an attestation that the key belongs to a separate account (§15.1).
  - Plus a happy path for each `SETTLE_ENV`, and a check that `escrow.publicKeyPem` comes back decoded.
- [ ] **Step 2:** Run `pnpm --filter @settle/config test`. Expected: the new cases FAIL.
- [ ] **Step 3:** Implement in `env.ts`. Parse the PEM with `crypto.createPublicKey` and check `asymmetricKeyDetails.modulusLength >= 4096`.
- [ ] **Step 4: Migrator password.** In `migrate-cli.ts`:
  - When `SETTLE_ENV` is `staging` or `production`, refuse to run if `DATABASE_APP_PASSWORD` is unset, equals `DEV_APP_PASSWORD`, or is shorter than 24 characters. This is the T4 deferral.
  - On every run, issue `ALTER ROLE settle_app_login PASSWORD …`, so rotating the secret and redeploying rotates the role.
  - Test names: `refuses the dev password outside local and ci`; `re-sets the login password on every run`.
- [ ] **Step 5:** Switch all the gates to `settleEnv`. Update `.env.example` (names and comments only) and the README table. The e2e and dev scripts set `SETTLE_ENV=local`, CI sets `ci`.
- [ ] **Step 6:** Run `pnpm turbo build typecheck lint test`. Expected: all pass.
- [ ] **Step 7:** Commit `feat(config): SETTLE_ENV, per-capability providers, fail-closed production gates`.

### Task 2: @settle/observability: logger, redaction, error reporting

**Files:**
- Create: `packages/observability/` (`package.json`, `src/index.ts`, `src/redact.ts`, `src/logger.ts`, `src/sentry.ts`, `src/*.test.ts`)
- Modify:
  - `packages/ports/src/system.ts`: add the ports
  - `apps/worker/src/log.ts`: re-export from observability, or delete it and update imports
  - `apps/api/src/app.ts`: request-id and access-log middleware
  - the depcruise config: observability is infrastructure

**Interfaces:**
- Produces (in `@settle/ports`):
  - `interface Logger { info(event: string, fields?: Record<string, unknown>): void; warn(...); error(event: string, fields?: Record<string, unknown>, err?: unknown): void; child(fields): Logger }`
  - `interface ErrorReporter { capture(err: unknown, context?: Record<string, unknown>): void }`
- Produces (in `@settle/observability`):
  - `redact(value: unknown): unknown`
  - `createLogger(opts: { service: "api" | "worker"; env: string; sink?: (line: string) => void; reporter?: ErrorReporter }): Logger`
  - `createSentryReporter(dsn: string, opts: { service; env; release? }): ErrorReporter`
  - `noopReporter`

- [ ] **Step 1: Write failing tests for `redact`** (`redact.test.ts`). Each input maps to a pinned output, applied recursively to objects, arrays and `Error` objects (message plus `cause`):
  - Any key matching `/(private_?key|secret|token|password|pepper|api_?key|authorization|cookie|code|pem|signature)/i` → `"[redacted]"`.
  - `accountNumber` or `account_number` → `"******" + last4`.
  - An email anywhere in a string, e.g. `ada@okafor.studio` → `a***@okafor.studio`.
  - A Nigerian phone number `0803 123 4417` or `+2348031234417` → `+234******4417`.
  - A 64-hex string (an EVM private-key shape) inside free text → `[redacted-hex]`. Tx hashes go under `txHash` keys and are kept.
  - `SecretHandoff` objects stay `[secret]`.
  - A cycle doesn't throw.
- [ ] **Step 2: Write failing tests for the logger.**
  - Logs are one JSON line per call with `ts`, `level`, `service`, `env`, `event` and the redacted fields.
  - `error(…, err)` logs the error's class name and redacted message, and calls `reporter.capture` once.
  - `child` merges fields.
- [ ] **Step 3: Write failing tests for `createSentryReporter`**, with an injected transport:
  - `beforeSend` runs `redact` over `event.extra`, `event.contexts`, `request.headers`, `request.data` and breadcrumbs.
  - `sendDefaultPii: false`.
  - Request cookies and the authorization header are dropped.
- [ ] **Step 4:** Implement until all three test files pass.
- [ ] **Step 5: Api request middleware.** Add a request id (`x-request-id`: incoming if it is a UUID, else a new uuidv7) echoed on the response. Write one access log per request with method, route pattern, status, ms and the request id, never the query string or body. Uncaught errors go to `reporter.capture`. Test: `access log carries no query string or body`.
- [ ] **Step 6:** Point the worker's `jsonLogger` callers at `createLogger({service:"worker"})`. Fold in carry-over T14 deferrals:
  - log `outbox.deferred_in_flight` with message id and kind when an in-flight message is deferred
  - `composeWorker` throws if `leaseMs <= handlerTimeoutMs`
- [ ] **Step 7:** Run `pnpm turbo build typecheck lint test`. Expected: pass, and depcruise clean.
- [ ] **Step 8:** Commit `feat(observability): redacting logger and error reporter`.

### Task 3: Field encryption for bank account numbers

**Files:**
- Create:
  - `packages/persistence/src/crypto/fieldCipher.ts` (+ test)
  - `packages/persistence/migrations/0009_bank_account_encryption.sql`
- Modify:
  - the bank-account repo in `packages/persistence/src/repos/`
  - `createUnitOfWork(db, opts)` signature
  - its call sites (composition roots, test harness)
  - `packages/ports/src/repos.ts`, only if the repo's return type exposes `accountNumber`

**Interfaces:**
- Produces:
  - `interface FieldCipher { seal(plain: string): string; open(sealed: string): string; index(plain: string): string; last4(plain: string): string }`
  - `createFieldCipher(keys: { current: string; keys: Record<string, Buffer> }): FieldCipher`
  - `createUnitOfWork(db: Db, opts: { cipher: FieldCipher }): UnitOfWork`
  - `testCipher()`, exported from `@settle/persistence/testing`
- Sealed format: `v1.{keyId}.{base64url(iv12)}.{base64url(ciphertext)}.{base64url(tag16)}`.
- The index is HMAC-SHA256 under a subkey derived as `HKDF(current key, "settle/bidx/v1")`, hex encoded. It always uses the **first** key in `PII_KEYS` order, so rotation doesn't break lookups.

- [ ] **Step 1: Write failing cipher tests:**
  - round trip
  - two seals of the same plaintext differ, and their indexes are equal
  - `open` with a key id that isn't loaded throws `UnknownKeyId`
  - a tampered tag throws
  - an old key id still opens after `current` changes
  - `last4("0123456789") === "6789"`
- [ ] **Step 2: Write the migration** `0009`:
  - Add `account_number_sealed text NOT NULL`, `account_number_bidx text NOT NULL` and `account_number_last4 char(4) NOT NULL`.
  - Drop `account_number`.
  - Replace `UNIQUE (user_id, bank_code, account_number)` with `UNIQUE (user_id, bank_code, account_number_bidx)`, plus an index on `(bank_code, account_number_bidx)`.
  - Start with a `DO` block that raises `bank_accounts must be empty: recreate dev databases with pnpm db:up` if any rows exist.
  - Keep the column-level grants consistent with 0004.
- [ ] **Step 3: Write failing repo tests:**
  - The stored row contains no plaintext digits run of 10 (assert on the raw row).
  - Reading the account back returns the plaintext number to the use case.
  - A duplicate insert for the same user, bank and number hits the unique constraint.
- [ ] **Step 4:** Implement. The repo seals on write and opens on read. Callers outside persistence never see sealed values.
- [ ] **Step 5:** Run `pnpm turbo build typecheck lint test`. Expected: pass, and existing signup tests unchanged.
- [ ] **Step 6:** Add `docs/adr/0009-field-encryption.md`. Cover:
  - what is encrypted
  - key rotation, by adding a key and switching `PII_KEY_CURRENT`
  - why the blind index uses the first key
  - BVN and NIN joining the same cipher in Phase 5
- [ ] **Step 7:** Commit `feat(persistence): encrypt bank account numbers at rest`.

### Task 4: KeyVault escrow adapter (envelope under an offline public key)

**Files:**
- Create:
  - `packages/adapter-escrow/` (`src/envelope.ts`, `src/vault.ts`, `src/index.ts`, tests)
  - `packages/persistence/migrations/0010_escrow.sql`
- Modify:
  - `packages/ports/src/providers.ts`: `KeyVault.escrow` gains `expect`
  - `packages/fakes/src/fakeVault.ts`
  - `packages/application/src/wallets/provision.ts` (+ test)
  - `docs/adr/0006-key-custody-kms-escrow.md`: add a Decision §Implementation

**Interfaces:**
- Changes: `KeyVault.escrow(ref: string, key: SecretHandoff, expect: { evmAddress: string }): Promise<Outcome<void>>`.
  - `provisionWallet` passes the wallet's `base` address, lowercased.
  - The fake checks it too, so the application tests cover the mismatch path.
- Produces:
  - `seal(publicKeyPem: string, keyId: string, secret: Uint8Array): EscrowEnvelope`
  - `type EscrowEnvelope = { v: 1; keyId: string; wrappedDek: string; iv: string; ciphertext: string; tag: string }`, with base64url fields
  - `open(envelope: EscrowEnvelope, unwrap: (wrappedDek: Uint8Array) => Promise<Uint8Array>): Promise<Uint8Array>`, exported only from `@settle/adapter-escrow/breakglass`, never from the main entry
  - `createEscrowVault(opts: { db: Db; publicKeyPem: string; keyId: string; clock: Clock }): KeyVault`
- Migration `0010`:
  - schema `escrow`
  - table `escrow.keys (ref text PRIMARY KEY, key_id text NOT NULL, envelope jsonb NOT NULL, evm_address text NOT NULL, created_at timestamptz NOT NULL)`
  - `GRANT USAGE ON SCHEMA escrow TO settle_app; GRANT INSERT ON escrow.keys TO settle_app;` with **no SELECT, UPDATE or DELETE**
  - a role `settle_escrow_reader` (NOLOGIN) with SELECT, granted to nobody by default

- [ ] **Step 1: Write failing envelope tests**, with a locally generated RSA-4096 key pair:
  - `open(seal(pub, id, s), privateDecrypt)` returns `s`.
  - Each seal uses a fresh data key and IV.
  - A tampered ciphertext, IV or tag throws.
  - `open` refuses `v !== 1`.
- [ ] **Step 2: Write failing vault tests** against the test DB:
  - `rejects a key that does not derive the wallet address`: returns `rejected("ESCROW_KEY_MISMATCH")` and writes nothing. Derive the address with viem's `privateKeyToAccount`; accept keys with or without `0x`.
  - Escrowing the same ref twice is `ok`, uses `INSERT … ON CONFLICT (ref) DO NOTHING`, and leaves one row.
  - The app role gets `permission denied` on `select * from escrow.keys`.
  - A DB failure returns `unknown`.
  - No log line or thrown message contains the key's hex. Spy on the logger, and on errors from `seal`.
- [ ] **Step 3:** Implement. Hex-decode the key into bytes, and zero the buffer (`fill(0)`) after sealing.
- [ ] **Step 4:** Update the port, the fakes and `provisionWallet`, passing `expect`.
  - Add `deriveEvmAddress(privateKeyHex: string): string` (lowercased) to `@settle/adapter-evm`, which already depends on viem. Both the escrow vault and the fakes use it.
  - `FakeWallet` now generates a real random secp256k1 key per account and returns its real address on every EVM chain. The address stays the same for all EVM chains, and the Solana address stays synthetic.
  - The fake vault performs the same derivation check.
  - Update the Phase 1 tests that assert the `fake-key-` prefix to assert a 64-hex key instead.
  - Extend `provision.test.ts`: `a vault key mismatch is needs_review and stores nothing`.
- [ ] **Step 5:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 6:** Amend ADR 0006 with:
  - the envelope format
  - why the private key is offline: cost now, with KMS as the upgrade path
  - where the private key lives: an offline machine, passphrase-encrypted, three copies
  - who may hold the passphrase: the founder, and one named second person
  - the insert-only grants
  - the address check (D2)
- [ ] **Step 7:** Commit `feat(escrow): offline-public-key envelope KeyVault with address check`.

### Task 5: OnSwitch WalletProvider for real: callback URL, adopt-by-name, export

**Files:**
- Modify:
  - `packages/adapter-onswitch/src/wallet.ts`, `src/index.ts`, `src/onswitch.test.ts`
  - fixtures under `src/fixtures/` (documented shapes, scrubbed)
  - `packages/application/src/wallets/provision.ts`: label `settle-{userId}`
- Test: `packages/adapter-onswitch/src/onswitch.test.ts`, and the conformance suite in `packages/fakes/src/conformance`

**Interfaces:**
- Consumes: `OnSwitchConfig`, gaining `callbackUrl: string`, which the composition root sets to `${PUBLIC_API_ORIGIN}/v1/hooks/onswitch`.
- `createAccount({ userId, label })` behaviour:
  1. `GET /wallets?name={label}`. If exactly one wallet matches, adopt it:
     - read its addresses from the list item, or from `GET /wallet/{id}` if the list omits them
     - re-fetch the key with `POST /wallet/export { wallet_id }`
  2. If more than one matches, return `rejected("WALLET_DUPLICATE_NAME")`. A human resolves it, and it never auto-picks.
  3. If none match, `POST /wallet/create { name: label, callback_url }`.
  - The lookup and the create are separate calls. A lookup that fails or times out returns `unknown` and never falls through to create.
- `manifest.createAccountRetrySafe` stays `true`, and is now justified by adopt-by-name. Add a comment that says so.
- Make `private_key` required in the create and export schemas (carry-over T8 deferral). If it's missing, return `rejected("WALLET_KEY_MISSING")`.

- [ ] **Step 1: Write failing tests** with a fake `fetch`:
  - `adopts an existing wallet by name after a timed-out create`: list returns one wallet, then export returns a key. No `POST /wallet/create` happens, and the key is handed off.
  - `two wallets with the label is rejected, never auto-picked`.
  - `a failed lookup is unknown and never creates`.
  - `create sends callback_url`.
  - `export without private_key is WALLET_KEY_MISSING`.
  - The key never appears in any log call (existing pattern).
  - The label is URL-encoded in the query.
- [ ] **Step 2:** Run `pnpm --filter @settle/adapter-onswitch test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Build the export and list response schemas from the documented shapes in `docs/v2/onswitch-capabilities.md` (§ endpoint map), and record them as fixtures through `tools/scrub.ts`. Put no real ids or keys in fixtures.
  - Unknown fields are ignored. Anything that doesn't parse is `unknown`.
- [ ] **Step 4:** Change `provisionWallet` to pass `label: \`settle-${userId}\``, and update its test.
- [ ] **Step 5:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 6:** Commit `feat(onswitch): adopt-by-name wallet creation with callback url`.

### Task 6: Notifiers (SES, ZeptoMail and Brevo), routing, and calm failure on sign-in

**Files:**
- Create:
  - `packages/adapter-ses/` (`src/email.ts`, `src/index.ts`, tests)
  - `packages/adapter-zeptomail/` (`src/email.ts`, `src/index.ts`, `src/fixtures/`, tests)
  - `packages/adapter-brevo/` (`src/email.ts`, `src/sms.ts`, `src/index.ts`, `src/fixtures/`, tests)
  - `packages/contracts/src/notifications.ts`: template ids, and the exact copy for each
  - `packages/application/src/notify/routedNotifier.ts` (+ test). It is vendor-free and takes ports only.
- Modify:
  - `packages/ports/src/providers.ts`: add the channel senders
  - `packages/application/src/identity/codes.ts` (+ test): a failed send invalidates the code
  - `apps/api/src/middleware/errors.ts`: map `PROVIDER_UNAVAILABLE`, and `PROVIDER_REJECTED` (currently a 500, per the carry-over T13 deferral)

**Interfaces:**
- Produces in ports:
  - `interface EmailSender { send(m: { to: string; subject: string; text: string; html: string }): Promise<Outcome<void>> }`
  - `interface SmsSender { send(m: { to: string; text: string }): Promise<Outcome<void>> }`
  - The existing `Notifier` port is unchanged for callers.
- Produces in application:
  - `createRoutedNotifier(o: { email: EmailSender; emailFallback?: EmailSender; sms: SmsSender; render: (template, data) => { subject; text; html; sms } }): Notifier`
  - On email, it falls back only when the primary returns `unknown` or `rejected("PROVIDER_UNAVAILABLE")`, never on other rejections.
  - `unconfiguredEmail` and `unconfiguredSms` always return `rejected("PROVIDER_UNAVAILABLE")`. They are used for `none`, and are the fail-closed restore item.
- Produces in adapters, each with a 10 s deadline:
  - `createSesEmail({ region, accessKeyId, secretAccessKey, fromEmail, fromName, configurationSet?, client?, log })`: SES v2 `SendEmail` through `@aws-sdk/client-sesv2`, with a simple content subject, text and HTML. An injected `client` is used in tests.
    - Map these errors to `rejected("PROVIDER_UNAVAILABLE")`, so the router falls back: `AccountSuspendedException`, `SendingPausedException`, and `MessageRejected` while the account is in the SES sandbox.
    - Throttling, 5xx and timeouts are `unknown`.
  - `createZeptoMailEmail({ token, fromEmail, fromName, fetch?, log })`: `POST https://api.zeptomail.com/v1.1/email` with header `Authorization: Zoho-enczapikey {token}`. The EU account host may be `api.zeptomail.eu`, so take the host from config `ZEPTOMAIL_HOST` (default `api.zeptomail.com`).
  - `createBrevoEmail({ apiKey, fromEmail, fromName, fetch?, log })`: `POST https://api.brevo.com/v3/smtp/email` with header `api-key`.
  - `createBrevoSms({ apiKey, sender, fetch?, log })`: `POST https://api.brevo.com/v3/transactionalSMS/sms` with `type: "transactional"`.
  - Check each exact path and body against the vendor's API reference while implementing, and record the request shape in a fixture.
  - Outcomes: 2xx → `ok`; 401, 403 or 5xx → `rejected("PROVIDER_UNAVAILABLE")` or `unknown` (5xx and timeouts are `unknown`); any other 4xx → `rejected("NOTIFY_REJECTED")`. The vendor's message text never crosses the port.
- Copy, from `docs/v2/design/settle-comms.html`:

  | Template | Subject (email) | Body / SMS |
  |---|---|---|
  | `sign_in_code` | `Your Settle code is {code with a space after the third digit}` | Pre-text: `It expires in 10 minutes. If you didn't ask for it, you can ignore this email.` SMS: `Your Settle code is {code}. It expires in 10 minutes.` |
  | `payment_received` | `{payerName} paid you {amount}` | Pre-text: `It's in your balance now. Receipt {serial}.` |

  When there's no payer name, use `Someone paid you {amount}`.

- [ ] **Step 1: Write failing adapter tests:**
  - the exact request body and headers for each adapter
  - the subject `Your Settle code is 482 913` for code `482913`
  - a 401 is rejected with the vendor's message text **absent** from the outcome
  - SES `SendingPausedException` → `PROVIDER_UNAVAILABLE`, so the router falls back to ZeptoMail
  - a 503 is `unknown`
  - a timeout is `unknown`
  - no log line contains the code or the full recipient address (redacted by the logger from Task 2)
- [ ] **Step 2: Write failing router tests:**
  - `falls back to the second email sender on unknown`
  - `does not fall back on NOTIFY_REJECTED`
  - sms always goes to the sms sender
  - with no fallback configured, the primary's outcome is returned as is
- [ ] **Step 3: Write a failing test** `a failed send leaves no usable code`. In `codes.ts`, when `notifier.send` isn't `ok`, the issued code row is marked consumed in the same request, so verifying it gives `CODE_INVALID`, and the API returns `PROVIDER_UNAVAILABLE`. The rate-limit event still counts.
- [ ] **Step 4:** Implement. In the web, check that `PROVIDER_UNAVAILABLE` already shows calm copy; if it doesn't, use `We couldn't send your code just now. Try again in a minute.`
- [ ] **Step 5:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 6:** Commit `feat(notify): SES, ZeptoMail and Brevo senders, routed notifier with email fallback`.

### Task 7: Alchemy chain webhooks as hints

**Files:**
- Create: `packages/adapter-alchemy/` (`src/webhook.ts`, `src/watcher.ts`, `src/index.ts`, `src/fixtures/`, tests)
- Modify: `apps/api/src/routes/hooks.ts` (+ test), `apps/api/src/types.ts`: `hooks.verifyAlchemy`, `hooks.alchemyHints`

**Interfaces:**
- Produces:
  - `verifyAlchemyWebhook(raw: Uint8Array, signature: string | undefined, signingKey: string): boolean`: hex HMAC-SHA256 over raw bytes, compared in constant time.
  - `alchemyWebhookToHints(raw: Uint8Array): ProviderHint[]`: parses `type: "ADDRESS_ACTIVITY"`, maps `event.network` `"BASE_MAINNET"` to `base` (other networks give no hints), and returns one `deposit` hint per distinct `activity[].hash`.
- Route `POST /v1/hooks/alchemy` follows the `/hooks/onswitch` pattern:
  1. verify `x-alchemy-signature`
  2. `storeInbound({ source: "alchemy", … })`
  3. enqueue a `hook:{chain}:{txHash}` hint per deposit hint
  4. return 200 `{ received: true }`
- It never credits.

- [ ] **Step 1: Write failing tests.**
  - With a fixture built from Alchemy's documented Address Activity payload (two activities in the same tx, one in another, one on `ETH_MAINNET`): `one hint per tx hash; re-serialised body fails signature`. The fixture gives 2 base hints. `JSON.stringify(JSON.parse(raw))` fails verification.
  - A missing signature returns 401.
  - A replayed identical body is stored once per body hash (existing dedupe behaviour) and enqueues no second message: the outbox dedupe key holds.
- [ ] **Step 2:** Implement, and run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 3:** Commit `feat(alchemy): signed address-activity webhooks become deposit hints`.

### Task 8: AddressWatcher port and address.watch job

**Files:**
- Modify:
  - `packages/ports/src/providers.ts`: `AddressWatcher`
  - `packages/adapter-alchemy/src/watcher.ts` (+ test)
  - `packages/fakes/src/`: `createFakeWatcher`, plus conformance
  - `packages/application/src/wallets/provision.ts` (+ test): enqueue `address.watch` in the same transaction that marks the wallet ready
  - `apps/worker/src/handlers/addressWatch.ts` (+ test), and handler registration

**Interfaces:**
- Produces: `interface AddressWatcher { watch(chain: Chain, addresses: string[]): Promise<Outcome<void>> }`.
- Alchemy implementation: `PATCH https://dashboard.alchemy.com/api/update-webhook-addresses` with header `X-Alchemy-Token` and body `{ webhook_id, addresses_to_add, addresses_to_remove: [] }`. Adding an address that is already watched is a no-op upstream, so retries are safe.
- Outbox kind `address.watch`, payload `{ chain, address }`, dedupe key `watch:{chain}:{address}`. It is enqueued only for chains in `payable`.
- Worker: `ok` → complete, `unknown` → `fail` (retry with backoff), `rejected` → dead-letter with the code.
- The poller stays the source of truth, so a dead-letter here degrades latency, never correctness. Say so in the handler comment.

- [ ] **Step 1: Write failing tests:**
  - adapter request shape
  - 5xx → unknown
  - `provision enqueues one address.watch per payable chain, in the ready transaction`: a failed provision enqueues nothing
  - worker handler outcomes
- [ ] **Step 2:** Implement, and run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 3:** Commit `feat(watch): register new wallet addresses with the indexer`.

### Task 9: Client IP behind Caddy, and the IP check route

**Files:**
- Modify:
  - `apps/api/src/middleware/clientIp.ts` (+ test)
  - `apps/api/src/routes/testing.ts`: add `/v1/_debug/ip`
  - `packages/config/src/env.ts` (+ test)
  - `docs/adr/0008-client-ip-trust.md`: add a "Deployment: Caddy" section

**Interfaces:**
- `TRUST_PROXY` stays, and is required to be `true` when `SETTLE_ENV` is `staging` or `production` (the api is always behind Caddy there).
- `GET /v1/_debug/ip` is a test route (D8 gating). It returns `{ bucket }`, the normalised bucket the rate limiter would use.

- [ ] **Step 1: Write failing tests:**
  - `SETTLE_ENV=production` with `TRUST_PROXY=false` → env error naming `TRUST_PROXY`.
  - `/_debug/ip` returns the right-most XFF bucket, with IPv6 bucketed by /64.
  - `/_debug/ip` is 404 in production and 401 on staging without `x-settle-test-key`.
- [ ] **Step 2:** Implement. Add the ADR 0008 deployment section, covering:
  - Caddy replaces client XFF by default.
  - `trusted_proxies` must never be set.
  - Only Caddy publishes ports.
  - Run the staging check with `/_debug/ip` after every Caddy change.
- [ ] **Step 3:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 4:** Commit `feat(ip): debug route and Caddy deployment rules for client IP`.

### Task 10: Real composition roots and production-gate integration tests

**Files:**
- Modify:
  - `apps/api/src/compose.ts`, `apps/worker/src/compose.ts`, `apps/api/src/types.ts`, `apps/worker/src/types.ts`
  - `packages/persistence/src/migrate-cli.ts`: `--with-fakes`
- Create: `apps/api/src/compose.test.ts`, `apps/worker/src/compose.test.ts`

**Interfaces:**
- Consumes: Tasks 1–9.
- `compose(env)` and `composeWorker(env)` wire by capability:

  | Capability | `PROVIDERS=fake` | `PROVIDERS=real` |
  |---|---|---|
  | wallet | fake | `createOnSwitch({ …, callbackUrl }).wallet` |
  | banks | fake | `createOnSwitch(…).banks` |
  | observer | fake | `createEvmObserver({ rpc: { base }, maxBlocks: env.baseScanMaxBlocks })` |
  | vault | fake | `createEscrowVault` |
  | watcher | fake | `createAlchemyWatcher` |
  | Alchemy hook route | registered only when `env.alchemy` is set | registered only when `env.alchemy` is set |

  Notifier: `createRoutedNotifier` built from `EMAIL_PROVIDER`, `EMAIL_FALLBACK` and `SMS_PROVIDER`; `fake` uses the fake notifier, and `none` uses the unconfigured senders.

  Logger and reporter: `createLogger`, plus `createSentryReporter` when `SENTRY_DSN` is set, else `noopReporter`.

  The cipher comes from `env.piiKeys`.
- Remove both "PROVIDERS=real is not supported" guards. This restores the 2f37e10 wiring, extended.
- **`compose` no longer runs `migrateFakes`.** The fake schema is created by `migrate --with-fakes`, which the dev scripts, the e2e and the staging deploy (while `PROVIDERS=fake`) pass. The api and worker containers then never get the owner URL: `DATABASE_URL` is set only on the `migrate` one-off service.

- [ ] **Step 1: Write failing integration tests**, with an injected `fetch` that answers every provider host with canned 200s, plus the test DB:
  - `composes with PROVIDERS=real and every capability is the real adapter`: assert `wallet.manifest.provider === "onswitch"` and the vault type.
  - `SETTLE_ENV=production refuses PROVIDERS=fake at compose, even if loadEnv was bypassed`.
  - `test routes are not registered in production`: `GET /v1/_test/last-code` → 404.
  - `staging test routes need x-settle-test-key`: 401 without it, 200 with it.
  - `compose never connects as the owner`: a spy on `createDb` sees only the app URL.
  - The worker passes `maxBlocks` through: assert via a spy observer factory, or by exporting a `describeWiring()` used only by tests.
- [ ] **Step 2:** Implement, and run `pnpm turbo build typecheck lint test` plus `pnpm e2e`. Expected: pass.
- [ ] **Step 3:** Commit `feat(compose): real provider wiring per capability, with gate tests`.

### Task 11: Heartbeats, health and data retention

**Files:**
- Modify: `apps/api/src/app.ts`, `apps/worker/src/worker.ts`, `apps/worker/src/main.ts`
- Create:
  - `apps/worker/src/loops/retention.ts` (+ test)
  - `apps/worker/src/health.ts` (+ test)
  - `packages/persistence/migrations/0011_heartbeats_and_retention.sql`

**Interfaces:**
- Each worker loop (`outbox`, `poll`, `retention`) upserts `worker_heartbeats (name text PRIMARY KEY, at timestamptz)` after every pass.
- Worker: an HTTP server on `WORKER_HEALTH_PORT` (default 4100), on the internal network only, used by the compose healthcheck. `/healthz` returns 503 if the outbox or poll loop hasn't ticked within 3× its interval.
- Retention loop, hourly, as the app role, deleting in batches of 1,000:
  - `rate_events` older than 48 h
  - `sign_in_codes` expired more than 7 days ago
  - `sessions` revoked or expired more than 30 days ago
  - Migration `0011` grants DELETE on exactly those three tables, plus INSERT and UPDATE on `worker_heartbeats`, to `settle_app`.
  - Ledger, outbox, deposit and webhook tables stay untouched.
- API:
  - `GET /v1/healthz` → 200 `{ ok: true }`, with no DB call.
  - `GET /v1/readyz` → 200 when `select 1` succeeds within 2 s **and** the `outbox` and `poll` heartbeats are under 2 minutes old, else 503 `{ ok: false, stale: string[] }`.
  - Neither is rate-limited, and neither reveals versions or env.

- [ ] **Step 1: Write failing tests:**
  - With an injected clock, worker health turns 503 when the poll loop is stalled.
  - Retention deletes only rows past each cutoff, and `delete from journal_entries` is still denied.
  - readyz returns 503 with `stale: ["poll"]` when the poll heartbeat is old, and 503 when the db hangs.
- [ ] **Step 2:** Implement, and run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 3:** Commit `feat(ops): heartbeats, health endpoints and retention`.

### Task 12: Offline escrow key, break-glass tool and the exit runbook

**Files:**
- Create:
  - `tools/escrow/` (`keygen.ts`, `verify.ts`, `verify.test.ts`, `keygen.test.ts`, `package.json`)
  - `docs/runbooks/escrow-exit.md`

**Interfaces:**
- `pnpm escrow:keygen --out <dir>` runs **on the offline machine only**:
  - generates an RSA-4096 key pair
  - writes `escrow-private.pem`, encrypted with a passphrase prompted twice: PKCS#8 with AES-256-CBC, scrypt or PBKDF2 with at least 600k iterations
  - writes `escrow-public.pem.b64`, ready for `ESCROW_PUBLIC_KEY_PEM`
  - writes `escrow-key-id.txt`, the fingerprint for `ESCROW_KEY_ID`
  - refuses to write into a git working tree
  - refuses to run if a network interface other than loopback is up, unless `--i-am-offline` is given
- `pnpm escrow:verify --ref wallet:{providerAccountId} --key <escrow-private.pem>`:
  - prompts for the passphrase
  - reads from `escrow.keys`. It needs `DATABASE_ESCROW_URL`: a login in role `settle_escrow_reader`, created only for the drill and dropped afterwards.
  - unwraps the data key with `privateDecrypt` (RSA-OAEP-SHA256), opens the envelope, and derives the EVM address
  - compares it with `escrow.keys.evm_address` and with `wallet_addresses`
  - prints exactly `match` or `MISMATCH`, with exit code 0 or 1. **It never prints, writes or returns key material.**
- The unwrap step is an injected function, `(wrappedDek: Uint8Array) => Promise<Uint8Array>`, with a single `fileKeyUnwrap(pemPath, passphrase)` implementation. A KMS implementation can be added later without touching the envelope format.

- [ ] **Step 1: Write failing tests:**
  - `keygen writes an encrypted private key and a matching fingerprint`: the private PEM can't be loaded without the passphrase.
  - keygen refuses a target inside a git repo.
  - `verify reports match without printing the key`: capture stdout and stderr and assert no 64-hex string appears.
  - A tampered envelope gives `MISMATCH` and exit code 1.
  - A wrong passphrase gives exit code 3, with `could not open the escrow key`.
  - A missing ref gives exit code 2 with `not found`.
- [ ] **Step 2:** Implement.
- [ ] **Step 3: Write `docs/runbooks/escrow-exit.md`:**
  - **Key ceremony:** an offline machine or a live USB, run keygen, and three copies of the encrypted private key (two USB drives in separate places, plus a printed copy of the PEM). The passphrase is stored apart from the key, with the founder and one named second person. Then wipe the machine's copy.
  - Putting the public key and fingerprint into each environment's env file.
  - The quarterly drill: verify 3 random wallets.
  - The full exit procedure: sweep a test wallet with only the escrowed key, as spec §9 requires before launch, and marked as a Phase 10 rehearsal.
  - **Upgrade to KMS later:** create the KMS key, then on the offline machine re-wrap each envelope's data key from the offline key to the KMS public key, as a batch script added at that time. Wallet keys are never decrypted for this.
- [ ] **Step 4:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 5:** Commit `feat(escrow): offline key ceremony, break-glass verify tool and exit runbook`.

### Task 13: Container images, Compose stacks and Caddy

**Files:**
- Create:
  - `apps/api/Dockerfile`, `apps/worker/Dockerfile`, `apps/web/Dockerfile`, `.dockerignore`
  - `deploy/compose.yml`: the base stack
  - `deploy/compose.staging.yml`, `deploy/compose.production.yml`: overrides
  - `deploy/Caddyfile`
  - `deploy/env/staging.env.example`, `deploy/env/production.env.example`: names only
  - `tools/deploy.test.ts`
- Modify:
  - `apps/web/next.config.ts`: `output: "standalone"`; the rewrite is only active when `API_ORIGIN` is set
  - `apps/web/instrumentation.ts`, `apps/web/sentry.server.config.ts`, `apps/web/sentry.client.config.ts`

**Interfaces:**
- Images:
  - multi-stage, `node:24-slim`, `pnpm deploy --prod` of the app
  - run as a non-root `node` user
  - `NODE_ENV=production`
  - no `.env*`, `docs/`, `**/fixtures/**` or tests inside
  - The web image is Next's standalone output.
  - The worker image also carries `packages/persistence/migrations` and the migrate CLI, and the compose `migrate` service reuses it.
- `deploy/compose.yml` services:

  | Service | Notes |
  |---|---|
  | `postgres` | `postgres:16`; volume `pgdata`; no published port; `archive_mode=on`; `archive_command` = WAL-G (Task 14) |
  | `migrate` | profile `tools`; `restart: "no"`; the only service with `DATABASE_URL` (owner) |
  | `api` | healthcheck `/v1/readyz` |
  | `worker` | healthcheck `:4100/healthz` |
  | `web` | — |

  - All services: `restart: unless-stopped`, memory limits sized for a 4 GB box (`postgres` 1g, `api` 512m, `worker` 512m, `web` 768m), and env from `env/{environment}.env`, which is mode 600 and never committed.
  - Caddy is a **separate** stack (`deploy/caddy/compose.yml`) shared by both environments. It joins each environment's network and is the only service publishing 80 and 443.
- Caddyfile:
  - `{$PROD_HOST}` and `{$STAGING_HOST}` each route `handle_path /api/*` → `api:4000` (stripping `/api`, so the api sees `/v1/...`), and everything else → `web:3000`.
  - `encode zstd gzip`
  - security headers: HSTS, `X-Content-Type-Options`, `Referrer-Policy strict-origin-when-cross-origin`, and frame-ancestors none
  - request bodies capped at 1 MB
  - no `trusted_proxies`
- Web Sentry:
  - `sendDefaultPii: false`
  - `beforeSend` runs `redact` and strips query strings from URLs (pay and receipt URLs carry amounts and notes)
  - session replay off

- [ ] **Step 1: Write failing tests** in `tools/deploy.test.ts`. They parse the compose YAML and read the Dockerfiles and Caddyfile as text, and assert:
  - Only the Caddy stack publishes ports.
  - `postgres` has no `ports`.
  - `DATABASE_URL` appears only on `migrate`.
  - Every Dockerfile has a `USER` that isn't root.
  - `.dockerignore` excludes `.env*`, `docs`, `**/fixtures` and `**/*.test.ts`.
  - The Caddyfile contains no `trusted_proxies`, and routes `/api/*` with `handle_path`.
  - The staging and production overrides differ only in project name, host, env file and `SETTLE_ENV`.
- [ ] **Step 2:** Implement. Then `docker compose -f deploy/compose.yml -f deploy/compose.staging.yml config` validates, and the three images build locally.
- [ ] **Step 3:** Bring the local stack up with fakes (`SETTLE_ENV=local`, Caddy on `localhost`) and run the Phase 1 e2e against `https://localhost`, with `E2E_BASE_URL` and Caddy's internal CA trusted for the run. Expected: PASS.
- [ ] **Step 4:** Commit `feat(deploy): images, compose stacks and Caddy`.

### Task 14: Off-box Postgres backups with a rehearsed restore

**Files:**
- Create:
  - `deploy/postgres/Dockerfile`: `postgres:16` plus the WAL-G binary at a pinned version, checksum-verified
  - `deploy/postgres/backup.sh`, `deploy/postgres/restore-drill.sh`
  - `deploy/postgres/balance-check.sql`
  - `tools/backup.test.ts`
- Modify: `deploy/compose.yml` (postgres image, archive settings, a nightly `backup` job)

**Interfaces:**
- WAL-G env, per environment:
  - `WALG_S3_PREFIX` (`s3://settle-backups/{environment}`)
  - `AWS_ENDPOINT` (the R2 endpoint), `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`
  - `WALG_LIBSODIUM_KEY` (32 bytes, hex)
  - `WALG_COMPRESSION_METHOD=zstd`
- Postgres: `archive_mode=on`, `archive_command='wal-g wal-push %p'`, `archive_timeout=60`.
- `backup.sh` runs nightly from the host's cron or a systemd timer: `wal-g backup-push`, then `wal-g delete retain FULL 14 --confirm`. It exits non-zero on failure, and a failure is reported to Sentry by a cron check-in (`SENTRY_DSN`, check-in slug `pg-backup-{environment}`).
- `balance-check.sql` returns zero rows when:
  - every journal entry's postings sum to zero per currency
  - the balance projection equals the sum of postings per account
- `restore-drill.sh {environment}`:
  1. starts a throwaway `postgres` container
  2. runs `wal-g backup-fetch LATEST`, then replays WAL to the latest point
  3. runs `balance-check.sql` and prints row counts for `journal_entries`, `postings` and `users`
  4. exits 0 only if the check returns zero rows
  5. removes the container
  - It never touches the live database.

- [ ] **Step 1: Write a failing test** in `tools/backup.test.ts`. Against the Phase 1 test DB, `balance-check.sql`:
  - returns zero rows on a ledger built through the use cases
  - returns one row after the test, as owner with triggers disabled, plants an unbalanced posting
- [ ] **Step 2: Write a failing test** that asserts the compose postgres service sets `archive_mode`, `archive_command` and `archive_timeout`, and that no WAL-G secret appears in any committed file.
- [ ] **Step 3:** Implement.
- [ ] **Step 4: Integration run.** Run `pnpm backup:e2e`: start MinIO plus the custom postgres image, write ledger entries, push a backup, write more, run the restore drill against MinIO, and see the post-backup entries present and the check pass. Wire it as a CI job that runs when `deploy/postgres/**` changes. Expected: PASS.
- [ ] **Step 5:** Commit `feat(backup): WAL-G archiving to object storage and a restore drill`.

### Task 15: Server bootstrap, deploy script, staging smoke test, runbooks and ADR 0010

**Files:**
- Create:
  - `scripts/deploy.sh`
  - `deploy/bootstrap.sh`
  - `.github/workflows/deploy.yml`
  - `apps/web/e2e/smoke.staging.spec.ts`
  - `docs/runbooks/server.md`, `docs/runbooks/deploy.md`, `docs/runbooks/restore.md`
  - `docs/adr/0010-hosting-and-environments.md`
- Modify:
  - `apps/web/playwright.config.ts`: a `staging-smoke` project selected by `E2E_BASE_URL`
  - `tools/deploy.test.ts`

**Interfaces:**
- `deploy/bootstrap.sh` is idempotent and run once as root on a fresh Ubuntu 24.04 box:
  1. creates a `deploy` user with SSH keys only
  2. disables password and root SSH login
  3. `ufw` allows 22, 80 and 443 only
  4. installs `unattended-upgrades`, `fail2ban`, and Docker Engine with the compose plugin
  5. creates `/srv/settle/{staging,production}` with mode 700, owned by `deploy`
  6. installs the backup systemd timers
- `scripts/deploy.sh {staging|production} [ref]`:
  1. SSH as `deploy`, `git fetch`, and check out `ref` (default: the tip of `origin/staging` or `origin/main`)
  2. `docker compose build`
  3. `docker compose run --rm migrate` (plus `--with-fakes` while that environment's `PROVIDERS=fake`)
  4. `docker compose up -d`
  5. poll `https://{host}/api/v1/readyz` for up to 120 s
  6. exit non-zero, and leave the previous containers running, if the build or migrate fails
  - It refuses `production` unless the ref is on `origin/main`.
- `deploy.yml`:
  - runs `scripts/deploy.sh staging` on push to `staging`, then the smoke test
  - runs `scripts/deploy.sh production` on push to `main`, with GitHub environment `production` requiring a reviewer
  - the SSH key and host fingerprint come from environment secrets
  - actions are pinned to full SHAs
- `pnpm e2e:smoke` runs against `E2E_BASE_URL` with `x-settle-test-key`:
  1. sign up `smoke-{timestamp}`, reading the code from `/api/v1/_test/last-code`
  2. create a link
  3. simulate a deposit through the fake chain test route
  4. see the receipt
  5. check that `/api/v1/_debug/ip` returns the runner's own IP bucket
  - It refuses to run if the host doesn't contain `staging` or `localhost`.

- [ ] **Step 1: Write failing tests** in `tools/deploy.test.ts`:
  - `deploy.sh` runs migrate before `up -d`, and refuses production off `main`. Assert on the script text with a dry-run flag `DEPLOY_DRY_RUN=1` that echoes commands instead of running them.
  - `deploy.yml` triggers on `staging` and `main` only, and its actions are SHA-pinned.
  - `bootstrap.sh` sets `PasswordAuthentication no` and `PermitRootLogin no`.
- [ ] **Step 2:** Implement. Run the smoke spec against the local Caddy stack from Task 13. Expected: PASS.
- [ ] **Step 3: Write the runbooks:**
  - `server.md`:
    - choosing and creating the VPS (2 vCPU, 4 GB, 80 GB, EU, Ubuntu 24.04)
    - DNS: `settleme.cash` and `staging.settleme.cash` A records
    - running bootstrap
    - creating the R2 bucket and its keys
    - filling `env/{environment}.env` from the examples, with the exact names from Task 1
    - the provider callbacks: OnSwitch `https://{host}/api/v1/hooks/onswitch`, Alchemy `https://{host}/api/v1/hooks/alchemy`
  - `deploy.md`:
    - first deploy, manual and CI deploys
    - promotion: PR `staging` → `main`
    - rollback: `scripts/deploy.sh production <previous sha>`. Migrations are forward-only and additive-first, so the previous code runs on the newer schema; state that as a rule for every migration.
  - `restore.md`:
    - disaster recovery onto a fresh box: bootstrap, `wal-g backup-fetch`, replay to the latest point, balance check, then start
    - the monthly drill (`restore-drill.sh`)
    - the note that the 0008 entry-txid and deferred balance triggers fire on COPY, so a `pg_dump` restore uses `--disable-triggers` only from a consistent dump, followed by the balance check. This is the carry-over restore item.
- [ ] **Step 4:** Write ADR 0010, covering D5–D9 and D12–D14:
  - the single-VPS hosting and its accepted single point of failure
  - `SETTLE_ENV`
  - per-capability providers
  - Caddy as the edge
  - self-hosted Postgres with WAL-G
  - SSH deploys
  - staging on fakes until a separate OnSwitch account exists
- [ ] **Step 5:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 6:** Commit `feat(deploy): bootstrap, deploy script, smoke test, runbooks and ADR 0010`.

---

## Carry-over items deliberately not in this phase

- **Per-intent poll allowance under carrier-grade NAT** (T18 deferral) moves to Phase 3. Phase 3 brings the config tables, so the limit can be a versioned setting instead of a constant.
- Every other item the carry-over doc tags for Phase 2 is assigned to a task above.

## Founder actions this phase needs (outside the repo)

None of these block Tasks 1–15; they block the first real deploy.

1. Create accounts or projects for:
   - **A VPS:** about $8 a month, with 2 vCPU, 4 GB RAM and 80 GB disk, in an EU region, on Ubuntu 24.04. Add my deploy SSH public key, or run `deploy/bootstrap.sh` yourself.
   - **DNS:** A records for `settleme.cash` and `staging.settleme.cash` pointing at the box. Cut over production DNS only at the Phase 10 launch: V1 keeps the domain until then, so production can use a temporary host such as `v2.settleme.cash`.
   - **Cloudflare R2:** a bucket `settle-backups` and an access key (free tier).
   - **Escrow key ceremony:** about 30 minutes, free. Use an offline laptop or live USB, two USB drives and a printer, following `docs/runbooks/escrow-exit.md`. Choose the second passphrase holder.
   - **ZeptoMail:** a mail agent with a verified sending domain.
   - **Amazon SES** (when you're ready to apply): verify the domain, request production access, and create an IAM user allowed only `ses:SendEmail`. Until SES approves, it stays unused.
   - **Brevo:** an API key, a verified sender as the email fallback, and SMS credits with a sender id.
   - **Alchemy:** a Base app and an Address Activity webhook per environment (free tier).
   - **Sentry:** projects for web, api and worker (free tier).
2. Ask OnSwitch for a **separate staging account** (§15.1). Until it exists, staging stays on `PROVIDERS=fake`.
3. Fix GitHub Actions billing, because CI didn't start on PR #1.
