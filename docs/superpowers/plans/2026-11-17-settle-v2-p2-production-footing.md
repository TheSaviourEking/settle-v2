# Settle V2 Phase 2: Production Footing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the Phase 1 slice on real infrastructure, and safely: real OnSwitch wallets with keys escrowed under AWS KMS, real sign-in codes (ZeptoMail and Brevo email, Brevo SMS), Alchemy address webhooks as hints, Sentry with redaction, and staging and production on Vercel with Neon Postgres.

**Architecture:** Same modular monolith. New capabilities arrive as ports with their own adapter packages:
- `KeyVault`, which exists, gets a real envelope-escrow adapter.
- `Notifier`, which exists, gets ZeptoMail and Brevo adapters behind a router.
- `AddressWatcher` is a new port, with an Alchemy adapter.
- `ErrorReporter` is a new port, with a Sentry adapter.

**Everything ships as one Vercel project:**
- The Next app serves the pages and mounts the Hono api at `/api/v1/*` in-process.
- Vercel Cron calls short worker "ticks" (outbox, chain poll, retention) every minute, and webhooks also wake the outbox through `waitUntil`.
- Postgres is Neon from the Vercel Marketplace.
- `staging` deploys to a Vercel custom environment named `staging`, and `main` deploys to production.

Only the composition roots name a vendor.

**Tech Stack:** As Phase 1 (TypeScript, pnpm 10, Turborepo, Hono, Next.js 15.5, Postgres 16, Drizzle, postgres.js, zod, vitest, Playwright). New:
- `node:crypto` for the escrow envelope and field encryption (no new crypto dependency)
- `@aws-sdk/client-kms`, used only in the break-glass escrow tool
- `@sentry/nextjs` for web, api routes and cron routes alike, and `@sentry/node` for local worker and api processes
- `@vercel/functions` for `waitUntil`
- `@vercel/config` for `vercel.ts`
- `viem`, used only to derive an address from a key at escrow time; `@settle/adapter-evm` uses it already, so check before adding it

**Spec:** [docs/superpowers/specs/2026-11-16-settle-v2-build-design.md](../specs/2026-11-16-settle-v2-build-design.md). Also read:
- [roadmap row 2](2026-11-16-settle-v2-roadmap.md)
- the Phase 1 carry-over doc: [2026-11-16-settle-v2-p1-decisions-and-carryover.md](2026-11-16-settle-v2-p1-decisions-and-carryover.md). Every Phase 2 item deferred there is assigned below.

**Branching:** work on `p2-production-footing`, cut from `staging`, and open the PR against `staging`. `main` is production and only receives promotions from `staging`.

## Decisions made for this phase (controller calls; the founder can overturn them)

| # | Decision | Why | Cost if wrong |
|---|---|---|---|
| D1 | **Escrow is envelope encryption under a KMS RSA public key.** The app encrypts each key locally: an AES-256-GCM data key wraps the secret, and RSA-OAEP-SHA256 wraps that data key using the public key of an AWS KMS asymmetric `RSA_4096` key, pinned in config as PEM. The app holds no decrypt capability and makes no KMS call at runtime. Ciphertext goes to schema `escrow`, where `settle_app` may INSERT and never SELECT. A break-glass CLI decrypts through KMS `Decrypt`. | Meets ADR 0006 and anti-goal "a private key is readable by application code" with no runtime KMS dependency, and the exit path stays real. | Swap the wrapper for KMS `Encrypt` calls; the stored format is versioned (`v1`). |
| D2 | **Before escrowing, the vault adapter checks that the key derives the wallet's EVM address**, and rejects with `ESCROW_KEY_MISMATCH` if not. | The app can never read escrow back, so a wrong key would only be discovered at the exit, too late. | One extra derivation per signup. |
| D3 | **Email: ZeptoMail first, Brevo as fallback. SMS: Brevo.** A `routedNotifier` chooses an adapter by channel. On email, if ZeptoMail returns `unknown` or a provider-unavailable rejection, the same message is sent through Brevo. The copy is ours, from templates in `@settle/contracts`. | ZeptoMail is a transactional-only sender, and Brevo covers SMS and gives a second route for email. A duplicate sign-in email is harmless, since it carries the same code. | One extra adapter; the fallback can be turned off with `EMAIL_FALLBACK=none`. |
| D4 | **AddressWatcher and chain webhooks use Alchemy** (Notify "Address Activity"), and the Base RPC is Alchemy too. | One vendor for RPC and address webhooks. Webhooks stay hints only (§15.3). | A new adapter; the poller still finds every deposit. |
| D5 | **Hosting: one Vercel project, region `fra1`.** The Next app serves the pages and mounts the api in-process, from `app/api/v1/[[...route]]/route.ts` delegating to `@settle/api`'s Hono `fetch`. Mobile calls the same `https://{host}/api/v1`. Requires Vercel **Pro**, for per-minute cron and the custom `staging` environment. | One deployable, one domain, a first-party cookie, and no proxy hop. Hono runs natively on Vercel's Node runtime with Fluid Compute. | The api stays a standalone Hono app (`apps/api/src/main.ts` still runs locally), so moving it to a server later is a new entry point, not a rewrite. |
| D6 | **`SETTLE_ENV` (`local`, `ci`, `staging`, `production`) separates the deployment from `NODE_ENV`, which becomes build mode only.** The production gates key off `SETTLE_ENV=production`. | Staging must run `NODE_ENV=production` builds on fakes, which today's gate forbids. | An env rename. |
| D7 | **Providers are chosen per capability:**<br>• `PROVIDERS` (`fake`, `real`): wallet, banks, observer and watcher<br>• `EMAIL_PROVIDER` (`zeptomail`, `brevo`, `fake`, `none`)<br>• `EMAIL_FALLBACK` (`brevo`, `none`)<br>• `SMS_PROVIDER` (`brevo`, `fake`, `none`)<br>Staging is `PROVIDERS=fake` with real email and SMS until a separate OnSwitch account exists (§15.1). | A staging site on fakes still needs real sign-in codes. | More knobs. |
| D8 | **Test routes off production:** allowed when `SETTLE_ENV` ≠ `production`. On `staging` they also need header `x-settle-test-key` matching `TEST_ROUTES_KEY` (min 32 characters). | Staging is public, and `/_test/last-code` would otherwise hand out sign-in codes. | One more secret. |
| D9 | **The client IP comes from Vercel's edge.** With the api in-process, every request (browser or mobile) enters through Vercel. With `CLIENT_IP_SOURCE=vercel`, the api takes `x-real-ip`, which Vercel sets from the TCP peer and overwrites, so clients can't forge it. ADR 0008 is rewritten for this. | One trusted edge, as ADR 0008 rule 1 wants. The two-edge problem disappears. | Confirm on staging with `/v1/_debug/ip` before production (Task 15). |
| D10 | **Wallet label becomes `settle-{userId}`**, and the OnSwitch adapter looks the wallet up by name before creating one. If it finds one, it re-fetches the key with `/wallet/export`. | `/wallet/create` has no idempotency, so a timed-out create would leave an orphan wallet holding a key we don't have. This closes the "cross-process wallet.provision duplication" deferral. | A recorded-shape test, plus a staging check once a separate account exists. |
| D11 | **Bank account numbers are encrypted at rest** (AES-256-GCM, key from `PII_KEYS`, with a key id for rotation), with an HMAC blind index for equality lookups and `last4` for display. The migration refuses a non-empty table, because nothing is deployed yet and dev databases are recreated. | Carry-over T10 deferral; Phase 5 needs per-number lookups. | Rewriting rows if real data existed, but none does. |
| D12 | **The worker runs as cron ticks on Vercel.** `@settle/worker` exports `outboxTick(deps, budgetMs)`, `pollTick(deps)` and `retentionTick(deps)`. Vercel Cron calls `/api/cron/outbox` and `/api/cron/poll` every minute, each with a 55 s budget, and `/api/cron/retention` daily. Webhook routes and sign-up also call `waitUntil(outboxTick(deps, 10_000))`, so hints and provisioning start within seconds. `apps/worker/src/main.ts` keeps the long-running loop for local development. | Vercel has no long-running processes. Outbox leases and fencing (Phase 1) already make overlapping ticks safe, and the Postgres outbox (ADR 0003) is unchanged. | Deposit latency without a webhook rises to at most about a minute plus confirmations. A server-hosted loop later is just `main.ts`. |
| D13 | **Postgres is Neon** (Vercel Marketplace, `aws-eu-central-1`), with one project per environment. The app connects through Neon's **pooled** URL with `prepare: false`, and migrations use the **direct** owner URL. | Serverless functions need a pooler. Phase 1 app code uses only transaction-scoped advisory locks (`pg_advisory_xact_lock`), which work through a transaction pooler. The session lock is used only by the migrator, on the direct URL. | `DATABASE_URL` is portable; switching to Supabase only means changing the URLs. |
| D14 | **Migrations run in GitHub Actions before each deploy, never in a Vercel build.** Vercel's Git auto-deploy is off for `staging` and `main` (`git.deploymentEnabled`), and Actions runs migrate, then `vercel build` and `vercel deploy --prebuilt`. PR preview deploys are off: they would have no database of their own. | A preview build must never migrate a shared database, and migrations must land before the code that needs them. | Previews can come back later with Neon branches. |

## Global Constraints

- The dependency rule (`contracts ← domain ← application ← {persistence, adapters/*} ← apps/*`) stays enforced by dependency-cruiser. New adapters are infrastructure packages named `@settle/adapter-<name>`.
- A provider name may appear only in its adapter package, in config env key names, in its webhook route path, and in the composition roots (ruling S9). `tools/providerNames.test.ts` gains `zeptomail`, `brevo`, `alchemy`, `neon` and `sentry` for `packages/domain`, `packages/application` and `apps/web`. The exceptions in `apps/web`: `instrumentation*.ts`, `sentry.*.config.ts` and `lib/server/runtime.ts` may name Sentry, and `next.config.ts` may call `withSentryConfig`.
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
5. **A client that forges `x-forwarded-for` to pick its own rate-limit bucket.** Under `CLIENT_IP_SOURCE=vercel` it is ignored, and the bucket comes from `x-real-ip`. Separately, overlapping cron ticks and `waitUntil` kicks never handle a message twice (Tasks 9 and 11, tests `under vercel, x-real-ip is used and a client-sent x-forwarded-for is ignored` and `two concurrent outboxTicks never handle one message twice`).

---

### Task 1: Environment v2: SETTLE_ENV, per-capability providers, fail-closed gates

**Files:**
- Modify: `packages/config/src/env.ts`, `packages/config/src/env.test.ts`, `.env.example`, `README.md` (Environment table)
- Modify: `packages/persistence/src/migrate-cli.ts`, `packages/persistence/src/appPassword.ts` (+ test)
- Modify: every `env.nodeEnv === "production"` gate in `apps/api`, `apps/worker`, `packages/fakes` (grep), switched to `env.settleEnv`

**Interfaces:**
- Produces: `Env` gains these fields:
  - `settleEnv: "local" | "ci" | "staging" | "production"`
  - `email: { primary: "zeptomail" | "brevo" | "fake" | "none"; fallback: "brevo" | "none" }`
  - `sms: "brevo" | "fake" | "none"`
  - `zeptomail: { token: string; host: string; fromEmail: string; fromName: string } | undefined`
  - `cronSecret: string | undefined`
  - `databaseAppPooled: boolean`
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
- `ZEPTOMAIL_TOKEN`, `ZEPTOMAIL_HOST` (default `api.zeptomail.com`), `ZEPTOMAIL_FROM_EMAIL`, `ZEPTOMAIL_FROM_NAME` (default `Settle`)
- `CRON_SECRET`: min 32 characters.
- `DATABASE_APP_POOLED`: default `false`.
- `DATABASE_URL` (owner): becomes optional for the api and worker at runtime; the migrator still requires it.
- `PUBLIC_API_ORIGIN`
- `TEST_ROUTES_KEY`
- `ESCROW_PUBLIC_KEY_PEM`: base64 of the PEM, so it fits on one line.
- `ESCROW_KEY_ID`: the KMS key ARN, used only by the break-glass tool and recorded with each envelope.
- `PII_KEYS`: `id1:base64key,id2:base64key`.
- `PII_KEY_CURRENT`
- `BREVO_API_KEY`, `BREVO_FROM_EMAIL`, `BREVO_FROM_NAME` (default `Settle`), `BREVO_SMS_SENDER` (default `Settle`)
- `ALCHEMY_NOTIFY_TOKEN`, `ALCHEMY_WEBHOOK_ID`, `ALCHEMY_SIGNING_KEY`
- `SENTRY_DSN`
- `BASE_SCAN_MAX_BLOCKS`

- [ ] **Step 1: Write failing tests** in `env.test.ts`, one `it` per rule. Each asserts that `loadEnv` throws an error naming the variable:
  - `SETTLE_ENV=production` with `PROVIDERS=fake` → `PROVIDERS`.
  - `SETTLE_ENV=production` with `EMAIL_PROVIDER` or `SMS_PROVIDER` set to `fake` or `none` → the variable is named.
  - `SETTLE_ENV` `staging` or `production` without `CRON_SECRET` (min 32), or with `DATABASE_APP_POOLED` not `true` → named.
  - `SETTLE_ENV=production` with `ENABLE_TEST_ROUTES=true` → `ENABLE_TEST_ROUTES`.
  - `SETTLE_ENV=staging`, `ENABLE_TEST_ROUTES=true` and `TEST_ROUTES_KEY` shorter than 32 characters → `TEST_ROUTES_KEY`.
  - `ONSWITCH_API_KEY=sandbox_x` in **any** `SETTLE_ENV` → `ONSWITCH_API_KEY`.
  - `PROVIDERS=real` missing any of `ONSWITCH_API_KEY`, `EVM_RPC_BASE`, `ESCROW_PUBLIC_KEY_PEM`, `ESCROW_KEY_ID`, `ALCHEMY_*` or `PUBLIC_API_ORIGIN` → **all** missing names in one error.
  - `EMAIL_PROVIDER=zeptomail` missing `ZEPTOMAIL_TOKEN` or `ZEPTOMAIL_FROM_EMAIL` → both named.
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

### Task 4: KeyVault escrow adapter (envelope under a KMS public key)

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
  - why there is no runtime KMS call
  - who holds `kms:Decrypt`: a break-glass IAM role with MFA, used only by `tools/escrow`
  - the insert-only grants
  - the address check (D2)
- [ ] **Step 7:** Commit `feat(escrow): KMS-public-key envelope KeyVault with address check`.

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

### Task 6: Notifiers (ZeptoMail and Brevo), routing, and calm failure on sign-in

**Files:**
- Create:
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
- [ ] **Step 6:** Commit `feat(notify): ZeptoMail and Brevo senders, routed notifier with email fallback`.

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

### Task 9: Client IP from Vercel's edge (rewrites ADR 0008)

**Files:**
- Modify:
  - `apps/api/src/middleware/clientIp.ts` (+ test)
  - `packages/config/src/env.ts` (+ test)
  - `apps/api/src/routes/testing.ts`: add `/v1/_debug/ip`
  - `docs/adr/0008-client-ip-trust.md`

**Interfaces:**
- Env: `CLIENT_IP_SOURCE`: `socket` | `xff-rightmost` | `vercel`.
  - It replaces `TRUST_PROXY`, and the old variable is refused with a message pointing at the new one.
  - It must be `vercel` when `SETTLE_ENV` is `staging` or `production`.
- API rule:
  - Under `vercel`: `x-real-ip`. If it's missing, the request gets 400, which can't happen on Vercel.
  - Under `xff-rightmost`: the right-most XFF entry, used by the local e2e.
  - Under `socket`: the socket address.
  - Normalisation (IPv4-mapped addresses, IPv6 bucketed by /64) is unchanged.
- `GET /v1/_debug/ip` is a test route (D8 gating). It returns `{ bucket }` so the deploy runbook can confirm the derived bucket.

- [ ] **Step 1: Write failing tests:**
  - under `vercel`, `x-real-ip` is used and a client-sent `x-forwarded-for` is ignored
  - a missing `x-real-ip` gives 400
  - `TRUST_PROXY` set → env error naming `CLIENT_IP_SOURCE`
  - `SETTLE_ENV=production` with `CLIENT_IP_SOURCE=socket` → env error
- [ ] **Step 2:** Implement. Rewrite ADR 0008 as version 2, covering:
  - the single edge, Vercel
  - the in-process api, so no proxy hop
  - why `x-real-ip` is trusted: Vercel overwrites it. Cite Vercel's request-headers doc in the ADR.
  - the staging check
- [ ] **Step 3:** Run `pnpm turbo build typecheck lint test`, and the e2e (`pnpm e2e`). Expected: pass. The e2e switches from `TRUST_PROXY` to `CLIENT_IP_SOURCE=xff-rightmost`.
- [ ] **Step 4:** Commit `feat(ip): client IP from Vercel's edge; ADR 0008 v2`.

### Task 10: Real composition roots and production-gate integration tests

**Files:**
- Modify:
  - `apps/api/src/compose.ts`, `apps/worker/src/compose.ts`, `apps/api/src/types.ts`, `apps/worker/src/types.ts`
  - `packages/persistence/src/db.ts`: pooled option
  - `packages/persistence/src/migrate-cli.ts`: `--with-fakes`
- Create: `apps/api/src/compose.test.ts`, `apps/worker/src/compose.test.ts`

**Interfaces:**
- Consumes: Tasks 1–9.
- `createDb(url, opts: { max?: number; pooled?: boolean })`. With `pooled: true` it sets `prepare: false` and defaults `max` to 5. Env `DATABASE_APP_POOLED=true` turns it on, and it is required when `SETTLE_ENV` is `staging` or `production`.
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

  Logger and reporter: `createLogger`, plus an `ErrorReporter` passed in by the caller (Task 13 gives the Next routes Sentry's). Without one, use `noopReporter`.

  The cipher comes from `env.piiKeys`.
- Remove both "PROVIDERS=real is not supported" guards. This restores the 2f37e10 wiring, extended.
- **`compose` no longer runs `migrateFakes`.** The fake schema is created by `migrate --with-fakes`, which the dev scripts, the e2e and the staging deploy (while `PROVIDERS=fake`) pass, so runtime never needs the owner URL. `DATABASE_URL` becomes optional at runtime and required only by the migrator.
- Both functions are safe to call once per serverless instance and cache their result, without opening a connection at import time.

- [ ] **Step 1: Write failing integration tests**, with an injected `fetch` that answers every provider host with canned 200s, plus the test DB:
  - `composes with PROVIDERS=real and every capability is the real adapter`: assert `wallet.manifest.provider === "onswitch"` and the vault type.
  - `SETTLE_ENV=production refuses PROVIDERS=fake at compose, even if loadEnv was bypassed`.
  - `test routes are not registered in production`: `GET /v1/_test/last-code` → 404.
  - `staging test routes need x-settle-test-key`: 401 without it, 200 with it.
  - `compose never connects as the owner`: a spy on `createDb` sees only the app URL.
  - `pooled db disables prepared statements`.
  - The worker passes `maxBlocks` through: assert via a spy observer factory, or by exporting a `describeWiring()` used only by tests.
- [ ] **Step 2:** Implement, and run `pnpm turbo build typecheck lint test` plus `pnpm e2e`. Expected: pass.
- [ ] **Step 3:** Commit `feat(compose): real provider wiring per capability, with gate tests`.

### Task 11: Worker as ticks, heartbeats, health and data retention

**Files:**
- Modify:
  - `apps/worker/src/worker.ts`, `apps/worker/src/loops/outbox.ts`, `apps/worker/src/loops/chainPoll.ts`, `apps/worker/src/main.ts`
  - `apps/worker/package.json`: export the tick API as `@settle/worker`
  - `apps/api/src/app.ts`
- Create:
  - `apps/worker/src/ticks.ts` (+ test)
  - `apps/worker/src/loops/retention.ts` (+ test)
  - `packages/persistence/migrations/0011_heartbeats_and_retention.sql`

**Interfaces:**
- Produces from `@settle/worker`:
  - `outboxTick(deps: WorkerDeps, budgetMs: number): Promise<{ handled: number }>`: claims and handles batches until the budget is spent or the queue is empty. It stops claiming at `budgetMs - handlerTimeoutMs`, so it never outlives its budget.
  - `pollTick(deps): Promise<void>`: one poll pass per chain.
  - `retentionTick(deps): Promise<{ deleted: Record<string, number> }>`
  - `composeWorker` (Task 10), exported too.
  - Each tick upserts `worker_heartbeats (name text PRIMARY KEY, at timestamptz)`.
  - `main.ts` keeps the long-running loop for local use by calling the same ticks on intervals. There is one code path.
- Retention runs as the app role, deleting in batches of 1,000:
  - `rate_events` older than 48 h
  - `sign_in_codes` expired more than 7 days ago
  - `sessions` revoked or expired more than 30 days ago
  - Migration `0011` grants DELETE on exactly those three tables, plus INSERT and UPDATE on `worker_heartbeats`, to `settle_app`.
  - Ledger, outbox, deposit and webhook tables stay untouched.
- API:
  - `GET /v1/healthz` → 200 `{ ok: true }`, with no DB call.
  - `GET /v1/readyz` → 200 when `select 1` succeeds within 2 s **and** the `outbox` and `poll` heartbeats are under 3 minutes old, else 503 `{ ok: false, stale: string[] }`.
  - Neither is rate-limited, and neither reveals versions or env.

- [ ] **Step 1: Write failing tests:**
  - `outboxTick stops claiming before its budget`: with an injected clock, the handler takes 0 ms, and the budget runs out after 3 batches.
  - `two concurrent outboxTicks never handle one message twice`: the existing fencing holds.
  - pollTick advances the cursor once.
  - Retention deletes only rows past each cutoff, and `delete from journal_entries` is still denied.
  - readyz returns 503 with `stale: ["poll"]` when the poll heartbeat is old, and 503 when the db hangs.
- [ ] **Step 2:** Implement, and run `pnpm turbo build typecheck lint test` plus `pnpm e2e`. Expected: pass.
- [ ] **Step 3:** Commit `feat(worker): tick API, heartbeats, health and retention`.

### Task 12: Break-glass escrow tool and the exit runbook

**Files:**
- Create:
  - `tools/escrow/` (`verify.ts`, `kms.ts`, `verify.test.ts`, `package.json` with `@aws-sdk/client-kms`)
  - `docs/runbooks/escrow-exit.md`

**Interfaces:**
- `pnpm escrow:verify --ref wallet:{providerAccountId}` reads from `escrow.keys` and decrypts the data key through KMS `Decrypt` (`RSAES_OAEP_SHA_256`, key `ESCROW_KEY_ID`). It needs `DATABASE_ESCROW_URL`: a login in role `settle_escrow_reader`, provisioned only for the drill.
- It opens the envelope, derives the EVM address, compares it with `escrow.keys.evm_address` and with `wallet_addresses`, and prints exactly `match` or `MISMATCH`, with exit code 0 or 1. **It never prints, writes or returns key material.**
- It refuses to run when `SETTLE_ENV` is `local` or `ci` with a real KMS key id. Tests inject the unwrap function.

- [ ] **Step 1: Write failing tests** with a local RSA pair as the injected unwrap:
  - `verify reports match without printing the key`: capture stdout and stderr and assert no 64-hex string appears.
  - A tampered envelope gives `MISMATCH` and exit code 1.
  - A missing ref gives exit code 2 with `not found`.
- [ ] **Step 2:** Implement.
- [ ] **Step 3: Write `docs/runbooks/escrow-exit.md`:**
  - creating the KMS key: `RSA_4096`, `ENCRYPT_DECRYPT`
  - exporting its public key as base64 PEM into `ESCROW_PUBLIC_KEY_PEM`
  - the break-glass IAM role with MFA
  - the quarterly drill: verify 3 random wallets
  - the full exit procedure: sweep a test wallet with only the escrowed key, as spec §9 requires before launch, and marked as a Phase 10 rehearsal
- [ ] **Step 4:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 5:** Commit `feat(escrow): break-glass verify tool and exit runbook`.

### Task 13: Api and worker hosted in the Next app (route handlers and cron)

**Files:**
- Create:
  - `apps/web/app/api/v1/[[...route]]/route.ts`
  - `apps/web/app/api/cron/outbox/route.ts`, `apps/web/app/api/cron/poll/route.ts`, `apps/web/app/api/cron/retention/route.ts`
  - `apps/web/lib/server/runtime.ts`: the cached env, compose and reporter for each instance
  - `apps/web/lib/server/cronAuth.ts` (+ test)
  - `apps/web/instrumentation.ts`, `apps/web/sentry.server.config.ts`, `apps/web/sentry.client.config.ts`
- Modify:
  - `apps/api/package.json`: export `@settle/api` with `createApiFetch`
  - `apps/api/src/app.ts`: base path
  - `apps/web/next.config.ts`: drop the rewrite; wrap with `withSentryConfig`
  - `apps/web/middleware.ts`: never match `/api/*`
  - the depcruise config
  - `apps/web/e2e/` harness: one web server instead of api plus web
  - `tools/providerNames.test.ts`: the allowed-files exception for Sentry

**Interfaces:**
- `@settle/api` exports `createApiFetch(composed: Composed): (req: Request) => Promise<Response>`. It serves the existing routes under `/api/v1/*` (Hono `basePath("/api")` over the existing `/v1` routes).
- `apps/api/src/main.ts` keeps serving the same app on 4000 for anyone who runs it standalone.
- `route.ts` exports `GET`, `POST`, `PUT`, `PATCH` and `DELETE`, delegating to the cached fetch:
  - `export const runtime = "nodejs"`, and no edge.
  - `export const dynamic = "force-dynamic"`.
  - `maxDuration = 30`.
  - Webhook routes use the raw body unchanged. The Hono `rawBody` middleware reads `req.arrayBuffer()`, so the request must reach Hono untouched. Test it.
- After a hook or sign-up request succeeds, the route calls `waitUntil(outboxTick(workerDeps, 10_000))` from `@vercel/functions`.
- Cron routes:
  - They require `Authorization: Bearer ${CRON_SECRET}`. Otherwise they return 401. Compare in constant time.
  - `maxDuration = 60`.
  - outbox runs `outboxTick(deps, 55_000)`, poll runs `pollTick`, and retention runs `retentionTick`.
  - Each returns a small JSON summary with no ids or amounts.
- Depcruise: only files under `apps/web/app/api/**` and `apps/web/lib/server/**` may import `@settle/api`, `@settle/worker`, `@settle/config` or `@settle/observability`. Nothing under `apps/web/app` outside `api/`, and nothing in `components`, may import them.
- Sentry:
  - `sendDefaultPii: false`
  - `beforeSend` runs `redact` from `@settle/observability` and strips query strings from URLs (pay and receipt URLs carry amounts and notes)
  - session replay off
  - The `ErrorReporter` passed to compose wraps `Sentry.captureException`.

- [ ] **Step 1: Write failing tests:**
  - `cronAuth rejects a missing or wrong bearer and accepts CRON_SECRET`.
  - A route-handler test calls `POST` with a signed Alchemy fixture and gets 200, which proves the raw body reaches the HMAC check intact.
  - `GET /api/v1/healthz` returns 200 through the Next handler.
  - The depcruise rule fails on a probe file `apps/web/components/__probe__.ts` importing `@settle/api` (pattern from Phase 1's violation probes).
- [ ] **Step 2:** Implement. Run the whole Phase 1 e2e against the single Next server (`pnpm e2e`). Expected: all pass with no test changes beyond the harness.
- [ ] **Step 3:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 4:** Commit `feat(web): host the api and worker ticks in the Next app`.

### Task 14: Vercel project config, Neon, and deploy workflows

**Files:**
- Create:
  - `apps/web/vercel.ts`
  - `.github/workflows/deploy.yml`
  - `tools/deploy.test.ts`
- Modify:
  - `.github/workflows/ci.yml`: add a `next build` with `SETTLE_ENV=ci`
  - `.env.example`

**Interfaces:**
- `apps/web/vercel.ts` (`@vercel/config/v1`):
  - framework `nextjs`
  - `regions: ["fra1"]`
  - `git.deploymentEnabled: { main: false, staging: false, "*": false }`, because Actions deploys
  - crons:

    | Path | Schedule |
    |---|---|
    | `/api/cron/outbox` | `* * * * *` |
    | `/api/cron/poll` | `* * * * *` |
    | `/api/cron/retention` | `17 3 * * *` |

  - The monorepo build command is `pnpm turbo build --filter=@settle/web...`.
- `deploy.yml`, with two jobs:
  - `staging`, on push to `staging`, GitHub environment `staging`:
    1. `pnpm install`
    2. `pnpm --filter @settle/persistence migrate` with `DATABASE_URL` = Neon **direct** owner URL, plus `--with-fakes` while staging is `PROVIDERS=fake`
    3. `vercel pull --environment=staging`
    4. `vercel build --target=staging`
    5. `vercel deploy --prebuilt --target=staging`
    6. the smoke test (Task 15)
  - `production`, on push to `main`: environment `production` (reviewer required), the same steps without `--with-fakes` and without the smoke test, and `--prod`.
  - Secrets come from GitHub environment secrets: `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, `DATABASE_URL`, `DATABASE_APP_PASSWORD`. Runtime secrets live in Vercel project env vars per environment, never in the workflow.
  - Third-party actions are pinned to full commit SHAs.

- [ ] **Step 1: Write failing tests** in `tools/deploy.test.ts`:
  - `deploy.yml` triggers on pushes to `staging` and `main` only.
  - Each job names its GitHub `environment`.
  - The migrate step runs before `vercel deploy`.
  - Every `uses:` is pinned to a 40-hex SHA.
  - No `env:` value in the workflow looks like a secret literal: matches `/[A-Za-z0-9_\-]{32,}/` outside `${{ secrets.* }}`.
  - `vercel.ts` declares the three crons and `fra1`.
- [ ] **Step 2:** Implement, and run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 3:** Commit `feat(deploy): Vercel config with crons, Neon migrations in Actions, deploy workflows`.

### Task 15: Staging smoke test, runbooks and ADR 0010

**Files:**
- Create:
  - `apps/web/e2e/smoke.staging.spec.ts`
  - `docs/runbooks/deploy.md`, `docs/runbooks/restore.md`
  - `docs/adr/0010-hosting-and-environments.md`
- Modify: `apps/web/playwright.config.ts`, adding a `staging-smoke` project selected by `E2E_BASE_URL`

**Interfaces:**
- `pnpm e2e:smoke` runs against `E2E_BASE_URL` with `x-settle-test-key` from `TEST_ROUTES_KEY`:
  1. sign up a throwaway user named `smoke-{timestamp}`, reading the code from `/api/v1/_test/last-code`
  2. create a link
  3. simulate a deposit through the fake chain test route
  4. call `/api/cron/outbox` and `/api/cron/poll` with `CRON_SECRET`, instead of waiting for the schedule
  5. see the receipt
  6. check that `/api/v1/_debug/ip` returns the runner's own IP bucket
- It refuses to run if `E2E_BASE_URL`'s host doesn't contain `staging` or `localhost`.

- [ ] **Step 1: Write the smoke spec**, reusing Phase 1 e2e helpers. Run it locally against `pnpm dev` with `SETTLE_ENV=local`. Expected: PASS.
- [ ] **Step 2: Write `docs/runbooks/deploy.md`.** It covers what the founder sets up:
  - **Vercel Pro:** the project from `apps/web`, a custom environment `staging` mapped to branch `staging`, and the domains `staging.settleme.cash` and `settleme.cash`.
  - **Neon:** through the Vercel Marketplace, one project per environment in `aws-eu-central-1`. Use the direct URL for the migrator and the pooled URL for `DATABASE_APP_URL`.
  - **AWS KMS:** a key per environment.
  - **ZeptoMail:** a mail agent with a verified domain.
  - **Brevo:** a sender, plus SMS credits.
  - **Alchemy:** a Base app, and an Address Activity webhook to `https://{host}/api/v1/hooks/alchemy`.
  - **Sentry:** a `settle-web` project.
  - **OnSwitch:** the callback is `https://{host}/api/v1/hooks/onswitch`.
  - The exact Vercel env var names from Task 1, for each environment.
  - The first deploy, and promotion (PR `staging` → `main`).
  - Rollback: `vercel rollback`. Migrations are forward-only, so a rollback must stay compatible with the newer schema. Every migration in this repo is additive-first; state that as a rule.
- [ ] **Step 3: Write `docs/runbooks/restore.md`:**
  - Use Neon point-in-time restore to a new branch.
  - Then run the ledger balance check query (included) before pointing the app at it.
  - For a `pg_restore`: the 0008 entry-txid triggers and the deferred balance trigger fire on COPY. Restore with `--disable-triggers` only from a dump of a consistent database, then run the balance check. This is the carry-over restore item.
- [ ] **Step 4:** Write ADR 0010, covering D5–D9 and D12–D14:
  - Vercel hosting, with the api and worker in-process
  - `SETTLE_ENV`
  - per-capability providers
  - Neon and pooling
  - migrations in Actions
  - staging on fakes until a separate OnSwitch account exists
- [ ] **Step 5:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 6:** Commit `docs: deploy and restore runbooks, ADR 0010; staging smoke test`.

---

## Carry-over items deliberately not in this phase

- **Per-intent poll allowance under carrier-grade NAT** (T18 deferral) moves to Phase 3. Phase 3 brings the config tables, so the limit can be a versioned setting instead of a constant.
- Every other item the carry-over doc tags for Phase 2 is assigned to a task above.

## Founder actions this phase needs (outside the repo)

None of these block Tasks 1–15; they block the first real deploy.

1. Create accounts or projects for:
   - **Vercel Pro:** link the repo, root `apps/web`, a custom environment `staging` mapped to branch `staging`, and the domains
   - **Neon:** through the Vercel Marketplace, one project per environment
   - **AWS:** a KMS `RSA_4096` key per environment, and the break-glass IAM role with MFA
   - **ZeptoMail:** a mail agent with a verified sending domain
   - **Brevo:** an API key, a verified sender as the email fallback, and SMS credits with a sender id
   - **Alchemy:** a Base app and an Address Activity webhook per environment
   - **Sentry:** a `settle-web` project
2. Ask OnSwitch for a **separate staging account** (§15.1). Until it exists, staging stays on `PROVIDERS=fake`.
3. Fix GitHub Actions billing, because CI didn't start on PR #1.
