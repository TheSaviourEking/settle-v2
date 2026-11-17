# Settle V2 Phase 2: Production Footing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the Phase 1 slice on real infrastructure, and safely: real OnSwitch wallets with keys escrowed under KMS, real sign-in codes by email and SMS, indexer address webhooks as hints, observability with redaction, and staging and production deploys.

**Architecture:** Same modular monolith. New capabilities arrive as ports with their own adapter packages:
- `KeyVault`, which exists, gets a real envelope-escrow adapter.
- `Notifier`, which exists, gets a Brevo adapter.
- `AddressWatcher` is a new port, with an Alchemy adapter.
- `ErrorReporter` is a new port, with a Sentry adapter in `@settle/observability`.

Only the two composition roots name a vendor. Deploys use Docker images for api and worker on Fly.io, Fly Managed Postgres, and Vercel for web. `staging` deploys staging; `main` deploys production.

**Tech Stack:** As Phase 1 (TypeScript, pnpm 10, Turborepo, Hono, Next.js 15.5, Postgres 16, Drizzle, zod, vitest, Playwright). New:
- `node:crypto` for the escrow envelope and field encryption (no new crypto dependency)
- `@aws-sdk/client-kms`, used only in the break-glass escrow tool
- `@sentry/node` and `@sentry/nextjs`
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
| D3 | **Notifier is Brevo** (transactional email and SMS). The copy is ours, rendered in the adapter from templates in `@settle/contracts`. The founder already has a Brevo account. | Unblocks real sign-in codes. The port keeps the choice reversible (spec §16). | A new adapter package. |
| D4 | **AddressWatcher and chain webhooks use Alchemy** (Notify "Address Activity"), and the Base RPC is Alchemy too. | One vendor for RPC and address webhooks. Webhooks stay hints only (§15.3). | A new adapter; the poller still finds every deposit. |
| D5 | **Hosting:** api and worker on Fly.io (`fra`), Fly Managed Postgres (`fra`), web on Vercel. | Long-running Node hosts (§14). EU latency to Lagos is fine for v1 volume. | Images are host-agnostic; only `deploy/fly/*` changes. |
| D6 | **`SETTLE_ENV` (`local`, `ci`, `staging`, `production`) separates the deployment from `NODE_ENV`, which becomes build mode only.** The production gates key off `SETTLE_ENV=production`. | Staging must run `NODE_ENV=production` builds on fakes, which today's gate forbids. | An env rename. |
| D7 | **The provider choice is per capability:** `PROVIDERS` (`fake`, `real`) covers money and chain (wallet, banks, observer, watcher); `NOTIFIER` (`fake`, `brevo`, `none`) is separate. Staging is `PROVIDERS=fake`, `NOTIFIER=brevo` until a separate OnSwitch account exists (§15.1). | A staging site on fakes still needs real sign-in codes. | Two knobs instead of one. |
| D8 | **Test routes off production:** allowed when `SETTLE_ENV` ≠ `production`. On `staging` they also need header `x-settle-test-key` matching `TEST_ROUTES_KEY` (min 32 characters). | Staging is public, and `/_test/last-code` would otherwise hand out sign-in codes. | One more secret. |
| D9 | **Client IP behind two edges:** the web app on Vercel proxies `/api/v1/*` to the api on Fly. The browser path and the mobile path have different trusted edges. See Task 9. This amends ADR 0008. | With today's rule, every web user would share Vercel's egress IP for rate limits. | Rate-limit buckets are wrong until fixed. |
| D10 | **Wallet label becomes `settle-{userId}`**, and the OnSwitch adapter looks the wallet up by name before creating one. If it finds one, it re-fetches the key with `/wallet/export`. | `/wallet/create` has no idempotency, so a timed-out create would leave an orphan wallet holding a key we don't have. This closes the "cross-process wallet.provision duplication" deferral. | A recorded-shape test, plus a staging check once a separate account exists. |
| D11 | **Bank account numbers are encrypted at rest** (AES-256-GCM, key from `PII_KEYS`, with a key id for rotation), with an HMAC blind index for equality lookups and `last4` for display. The migration refuses a non-empty table, because nothing is deployed yet and dev databases are recreated. | Carry-over T10 deferral; Phase 5 needs per-number lookups. | Rewriting rows if real data existed, but none does. |

## Global Constraints

- The dependency rule (`contracts ← domain ← application ← {persistence, adapters/*} ← apps/*`) stays enforced by dependency-cruiser. New adapters are infrastructure packages named `@settle/adapter-<name>`.
- A provider name may appear only in its adapter package, in config env key names, in its webhook route path, and in the composition roots (ruling S9). `tools/providerNames.test.ts` gains `brevo`, `alchemy` and `sentry` for `packages/domain`, `packages/application` and `apps/web`. The exception is `@sentry/nextjs`, which `apps/web` may import only in `instrumentation*.ts` and `sentry.*.config.ts`.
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
5. **A client that talks to the api directly and forges client-IP headers.** The forged values are ignored, and its bucket is its real address (Task 9, test `forged x-settle-client-ip without the edge secret is ignored`).

---

### Task 1: Environment v2: SETTLE_ENV, per-capability providers, fail-closed gates

**Files:**
- Modify: `packages/config/src/env.ts`, `packages/config/src/env.test.ts`, `.env.example`, `README.md` (Environment table)
- Modify: `packages/persistence/src/migrate-cli.ts`, `packages/persistence/src/appPassword.ts` (+ test)
- Modify: every `env.nodeEnv === "production"` gate in `apps/api`, `apps/worker`, `packages/fakes` (grep), switched to `env.settleEnv`

**Interfaces:**
- Produces: `Env` gains these fields:
  - `settleEnv: "local" | "ci" | "staging" | "production"`
  - `notifier: "fake" | "brevo" | "none"`
  - `publicApiOrigin: string` (used to build webhook callback URLs)
  - `testRoutesKey: string | undefined`
  - `escrow: { publicKeyPem: string; keyId: string } | undefined`
  - `piiKeys: { current: string; keys: Record<string, Buffer> }` (each key 32 bytes)
  - `brevo: { apiKey: string; fromEmail: string; fromName: string; smsSender: string } | undefined`
  - `alchemy: { notifyToken: string; webhookId: string; signingKey: string } | undefined`
  - `sentryDsn: string | undefined`
  - `baseScanMaxBlocks: bigint` (default `10000n`)
- The `nodeEnv` field stays, and only means build mode.

New env keys:
- `SETTLE_ENV`: required, no default.
- `NOTIFIER`: required, no default.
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
  - `SETTLE_ENV=production` with `NOTIFIER` `fake` or `none` → `NOTIFIER`.
  - `SETTLE_ENV=production` with `ENABLE_TEST_ROUTES=true` → `ENABLE_TEST_ROUTES`.
  - `SETTLE_ENV=staging`, `ENABLE_TEST_ROUTES=true` and `TEST_ROUTES_KEY` shorter than 32 characters → `TEST_ROUTES_KEY`.
  - `ONSWITCH_API_KEY=sandbox_x` in **any** `SETTLE_ENV` → `ONSWITCH_API_KEY`.
  - `PROVIDERS=real` missing any of `ONSWITCH_API_KEY`, `EVM_RPC_BASE`, `ESCROW_PUBLIC_KEY_PEM`, `ESCROW_KEY_ID`, `ALCHEMY_*` or `PUBLIC_API_ORIGIN` → **all** missing names in one error.
  - `NOTIFIER=brevo` missing `BREVO_API_KEY` or `BREVO_FROM_EMAIL` → both named.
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

### Task 6: Notifier adapter (Brevo) and calm failure on sign-in

**Files:**
- Create: `packages/adapter-brevo/` (`src/notifier.ts`, `src/templates.ts`, `src/index.ts`, tests)
- Create: `packages/contracts/src/notifications.ts`: template ids, and the exact copy for each
- Modify:
  - `packages/application/src/identity/codes.ts` (+ test): a failed send invalidates the code
  - `apps/api/src/middleware/errors.ts`: map `PROVIDER_UNAVAILABLE`, and `PROVIDER_REJECTED` (currently a 500, per the carry-over T13 deferral)

**Interfaces:**
- Produces: `createBrevoNotifier(opts: { apiKey: string; fromEmail: string; fromName: string; smsSender: string; fetch?: typeof fetch; log: Logger }): Notifier`. Its outcomes:
  - `email` → `POST https://api.brevo.com/v3/smtp/email` with header `api-key`.
  - `sms` → `POST https://api.brevo.com/v3/transactionalSMS/sms` with `type: "transactional"`. Check the exact path against Brevo's API reference while implementing, and record the shape in a fixture.
  - A 2xx response is `ok`.
  - A 4xx is `rejected("NOTIFY_REJECTED")`.
  - A 5xx, a timeout (10 s) or a network error is `unknown`.
- Also produces `unconfiguredNotifier: Notifier`, which always returns `rejected("PROVIDER_UNAVAILABLE")`. Used when `NOTIFIER=none`, and it is the fail-closed restore item.
- Copy, from `docs/v2/design/settle-comms.html`:

  | Template | Subject (email) | Body / SMS |
  |---|---|---|
  | `sign_in_code` | `Your Settle code is {code with a space after the third digit}` | Pre-text: `It expires in 10 minutes. If you didn't ask for it, you can ignore this email.` SMS: `Your Settle code is {code}. It expires in 10 minutes.` |
  | `payment_received` | `{payerName} paid you {amount}` | Pre-text: `It's in your balance now. Receipt {serial}.` |

  When there's no payer name, use `Someone paid you {amount}`.

- [ ] **Step 1: Write failing adapter tests:**
  - the exact request body and headers for email and for SMS
  - the subject `Your Settle code is 482 913` for code `482913`
  - a 401 is `rejected` with Brevo's message text **absent** from the outcome
  - a 503 is `unknown`
  - a timeout is `unknown`
  - no log line contains the code or the full recipient address (redacted by the logger from Task 2)
- [ ] **Step 2: Write a failing test** `a failed send leaves no usable code`. In `codes.ts`, when `notifier.send` isn't `ok`, the issued code row is marked consumed in the same request, so verifying it gives `CODE_INVALID`, and the API returns `PROVIDER_UNAVAILABLE`. The rate-limit event still counts.
- [ ] **Step 3:** Implement both. In the web, check that `PROVIDER_UNAVAILABLE` already shows calm copy; if it doesn't, use `We couldn't send your code just now. Try again in a minute.`
- [ ] **Step 4:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 5:** Commit `feat(notify): Brevo notifier, fail-closed default, calm send failure`.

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

### Task 9: Client IP behind two edges (amends ADR 0008)

**Files:**
- Modify:
  - `apps/api/src/middleware/clientIp.ts` (+ test)
  - `packages/config/src/env.ts`: `CLIENT_IP_SOURCE`, `EDGE_SECRET`
  - `apps/web/middleware.ts`, or `apps/web/src/middleware.ts`, wherever the Next middleware lives
  - `docs/adr/0008-client-ip-trust.md`

**Interfaces:**
- Env:
  - `CLIENT_IP_SOURCE`: `socket` | `xff-rightmost` | `fly`. It replaces `TRUST_PROXY`, and the old variable is refused with a message pointing at the new one.
  - `EDGE_SECRET`: min 32 characters. Required when `SETTLE_ENV` is `staging` or `production`.
- API rule:
  - If the request carries `x-settle-edge` equal to `EDGE_SECRET` (constant-time compare) and a valid `x-settle-client-ip`, that IP is the client.
  - Otherwise the client is `Fly-Client-IP` under `fly`, the right-most XFF entry under `xff-rightmost`, or the socket address under `socket`.
  - Normalisation (IPv4-mapped addresses, IPv6 bucketed by /64) is unchanged.
- Web: Next middleware on `/api/v1/:path*` sets `x-settle-edge` and `x-settle-client-ip` on the rewritten request. The IP comes from the first `x-forwarded-for` entry, which Vercel sets from the TCP peer and doesn't accept from clients. Any client-sent `x-settle-*` headers are removed first.

- [ ] **Step 1: Write failing api tests:**
  - `forged x-settle-client-ip without the edge secret is ignored`
  - the edge secret plus the header gives that IP
  - the edge secret plus a malformed IP gives 400
  - under `fly`, the `Fly-Client-IP` header is used
  - `TRUST_PROXY` set → env error naming `CLIENT_IP_SOURCE`
- [ ] **Step 2: Write a failing web middleware test**, a unit test of the middleware function: client-sent `x-settle-edge` is stripped, then re-set from env.
- [ ] **Step 3:** Implement. Rewrite ADR 0008 as version 2, covering both paths: browser → Vercel → Fly, and mobile → Fly. Include a staging check: `GET /v1/_debug/ip`, a test route behind `TEST_ROUTES_KEY`, which echoes the derived bucket so the deploy runbook can confirm it.
- [ ] **Step 4:** Run `pnpm turbo build typecheck lint test`, and the e2e (`pnpm e2e`). Expected: pass. The e2e switches from `TRUST_PROXY` to `CLIENT_IP_SOURCE=xff-rightmost`.
- [ ] **Step 5:** Commit `feat(ip): trusted edge header for web traffic; ADR 0008 v2`.

### Task 10: Real composition roots and production-gate integration tests

**Files:**
- Modify: `apps/api/src/compose.ts`, `apps/worker/src/compose.ts`, `apps/api/src/types.ts`, `apps/worker/src/types.ts`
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

  Notifier: `fake` → fake, `brevo` → Brevo, `none` → `unconfiguredNotifier`.

  Logger and reporter: `createLogger`, plus Sentry when `SENTRY_DSN` is set, else `noopReporter`.

  The cipher comes from `env.piiKeys`.
- Remove both "PROVIDERS=real is not supported" guards. This restores the 2f37e10 wiring, extended.
- `migrateFakes` runs only when `PROVIDERS=fake`.

- [ ] **Step 1: Write failing integration tests**, with an injected `fetch` that answers every provider host with canned 200s, plus the test DB:
  - `composes with PROVIDERS=real and every capability is the real adapter`: assert `wallet.manifest.provider === "onswitch"` and the vault type.
  - `SETTLE_ENV=production refuses PROVIDERS=fake at compose, even if loadEnv was bypassed`.
  - `test routes are not registered in production`: `GET /v1/_test/last-code` → 404.
  - `staging test routes need x-settle-test-key`: 401 without it, 200 with it.
  - The worker composes with real providers and passes `maxBlocks` through: assert via a spy observer factory, or by exporting a `describeWiring()` used only by tests.
- [ ] **Step 2:** Implement, and run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 3:** Commit `feat(compose): real provider wiring per capability, with gate tests`.

### Task 11: Health, readiness and data retention

**Files:**
- Modify: `apps/api/src/app.ts`, `apps/worker/src/main.ts`, `apps/worker/src/worker.ts`
- Create:
  - `apps/worker/src/loops/retention.ts` (+ test)
  - `apps/worker/src/health.ts`
  - `packages/persistence/migrations/0011_retention_grants.sql`

**Interfaces:**
- API:
  - `GET /healthz` → 200 `{ ok: true }`, with no DB call.
  - `GET /readyz` → 200 when `select 1` succeeds within 2 s, else 503. Neither is rate-limited, and neither reveals versions or env.
- Worker: an HTTP server on `WORKER_HEALTH_PORT` (default 4100) serving `/healthz`. It returns 503 if the outbox loop or the poll loop hasn't ticked within 3× its interval.
- Retention loop, hourly, as the app role, deleting in batches of 1,000:
  - `rate_events` older than 48 h
  - `sign_in_codes` expired more than 7 days ago
  - `sessions` revoked or expired more than 30 days ago
  - Migration `0011` grants DELETE on exactly those three tables to `settle_app`.
  - Ledger, outbox, deposit and webhook tables stay untouched.

- [ ] **Step 1: Write failing tests:**
  - the readyz 503 path, using a db stub that hangs
  - worker health turns 503 when a loop is stalled (injected clock)
  - retention deletes only rows past each cutoff, and a test asserts `delete from journal_entries` is still denied
- [ ] **Step 2:** Implement, and run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 3:** Commit `feat(ops): health endpoints and retention for identity tables`.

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

### Task 13: Containers and Fly.io deploy config

**Files:**
- Create:
  - `apps/api/Dockerfile`, `apps/worker/Dockerfile`, `.dockerignore`
  - `deploy/fly/api.staging.toml`, `api.production.toml`, `worker.staging.toml`, `worker.production.toml`
  - `tools/deploy.test.ts`

**Interfaces:**
- Images:
  - multi-stage, `node:24-slim`, `pnpm deploy --prod` of the app
  - run as a non-root `node` user
  - `NODE_ENV=production`
  - no `.env*`, `docs/`, `**/fixtures/**` or tests inside
  - The worker image also carries `packages/persistence/migrations` and the migrate CLI.
- Fly config:
  - region `fra`
  - `api`: `[http_service]` on 4000, `force_https`, a health check on `/healthz`, and `release_command = "node packages/persistence/dist/migrate-cli.js"`, run with the owner `DATABASE_URL` as a Fly secret
  - `worker`: no public service, health check on 4100
  - `CLIENT_IP_SOURCE=fly`
  - every secret is a Fly secret, and none goes in the toml
- Postgres: Fly Managed Postgres in `fra`. The owner URL is used only by the release command, and the app login URL is used by both apps.

- [ ] **Step 1: Write failing tests** in `tools/deploy.test.ts`. They parse the toml and Dockerfiles as text and assert:
  - there are no `[env]` keys matching the secret pattern from Task 2
  - every Dockerfile has a `USER` that isn't root
  - `.dockerignore` excludes `.env*`, `docs`, `**/fixtures` and `**/*.test.ts`
  - staging and production differ only in app name and `SETTLE_ENV`
- [ ] **Step 2:** Implement. Build both images locally with `docker build -f apps/api/Dockerfile .` and the same for the worker. Expected: they build, and `docker run --rm <img> node -e "require('fs').existsSync('.env')||process.exit(0)"` exits 0.
- [ ] **Step 3:** Commit `feat(deploy): api and worker images, Fly config for staging and production`.

### Task 14: Web on Vercel, Sentry for web, CI deploy workflows

**Files:**
- Create:
  - `apps/web/vercel.ts`
  - `apps/web/instrumentation.ts`, `apps/web/sentry.client.config.ts`, `apps/web/sentry.server.config.ts`
  - `.github/workflows/deploy.yml`
- Modify: `.github/workflows/ci.yml`, to add a docker build job

**Interfaces:**
- `apps/web/vercel.ts` (`@vercel/config`):
  - framework `nextjs`
  - monorepo build `pnpm turbo build --filter=@settle/web`
  - no rewrites there: the Next config's `/api/v1/*` rewrite to `API_ORIGIN` stays the single source
- Web Sentry:
  - `sendDefaultPii: false`
  - `beforeSend` strips query strings from URLs. Pay and receipt URLs carry amounts and notes.
  - session replay off
- `deploy.yml`:
  - on push to `staging`: `flyctl deploy` for `api.staging` and `worker.staging`, then the staging smoke test (Task 15)
  - on push to `main`: the production apps
  - Vercel builds web from its own Git integration: `staging` maps to the Vercel preview environment named `staging`, and `main` to production
  - uses `FLY_API_TOKEN` from GitHub environment secrets (`staging`, `production`)
  - the production environment requires a reviewer

- [ ] **Step 1: Write a failing test** in `tools/deploy.test.ts`. It asserts that `deploy.yml`:
  - triggers on pushes to `staging` and `main` only
  - names the GitHub `environment`
  - pins third-party actions to a full commit SHA
- [ ] **Step 2:** Implement, and run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 3:** Commit `feat(deploy): Vercel web config, web Sentry, deploy workflows`.

### Task 15: Staging smoke test and deploy runbook

**Files:**
- Create:
  - `apps/web/e2e/smoke.staging.spec.ts`
  - `docs/runbooks/deploy.md`, `docs/runbooks/restore.md`
  - `docs/adr/0010-hosting-and-environments.md`
- Modify: `apps/web/playwright.config.ts`, adding a `staging-smoke` project selected by `E2E_BASE_URL`

**Interfaces:**
- `pnpm e2e:smoke` runs against `E2E_BASE_URL` with `x-settle-test-key` from `TEST_ROUTES_KEY`:
  1. sign up a throwaway user named `smoke-{timestamp}`, reading the code from `/v1/_test/last-code`
  2. create a link
  3. simulate a deposit through the fake chain test route
  4. see the receipt
  5. check `/v1/_debug/ip` returns the runner's own IP bucket
- It refuses to run if `E2E_BASE_URL`'s host contains `settleme.cash` without `staging`.

- [ ] **Step 1: Write the smoke spec**, reusing Phase 1 e2e helpers. Run it locally against `pnpm dev` with `SETTLE_ENV=local`. Expected: PASS.
- [ ] **Step 2: Write `docs/runbooks/deploy.md`.** It covers the accounts the founder creates (Fly, Fly MPG, Vercel, AWS KMS, Brevo with a verified sender domain, Alchemy with a webhook, Sentry), and then for each:
  - the exact secret names from Task 1
  - first deploy: create the DB, set secrets, deploy the worker (runs migrations) then the api
  - Alchemy webhook URL `https://{api host}/v1/hooks/alchemy`
  - DNS: `api.staging.settleme.cash` and `staging.settleme.cash`
  - promotion: PR `staging` → `main`
- [ ] **Step 3: Write `docs/runbooks/restore.md`.** Restore with `pg_restore` as the owner. The 0008 entry-txid triggers and the deferred balance trigger fire on COPY, so restore with `--disable-triggers` only from a dump of a consistent database, then run the ledger balance check query (included) before opening traffic. This is the carry-over restore item.
- [ ] **Step 4:** Write ADR 0010, covering D5–D8: hosting, `SETTLE_ENV`, per-capability providers, and staging on fakes until a separate OnSwitch account exists.
- [ ] **Step 5:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 6:** Commit `docs: deploy and restore runbooks, ADR 0010; staging smoke test`.

---

## Carry-over items deliberately not in this phase

- **Per-intent poll allowance under carrier-grade NAT** (T18 deferral) moves to Phase 3. Phase 3 brings the config tables, so the limit can be a versioned setting instead of a constant.
- Every other item the carry-over doc tags for Phase 2 is assigned to a task above.

## Founder actions this phase needs (outside the repo)

None of these block Tasks 1–15; they block the first real deploy.

1. Create accounts or projects for:
   - **Fly.io:** two apps per environment, plus Managed Postgres
   - **Vercel:** link the repo, and map `staging` to an environment
   - **AWS:** a KMS key per environment, and the break-glass role
   - **Brevo:** verify a sender domain, and buy SMS credits
   - **Alchemy:** a Base app and an Address Activity webhook per environment
   - **Sentry:** projects for api, worker and web
2. Ask OnSwitch for a **separate staging account** (§15.1). Until it exists, staging stays on `PROVIDERS=fake`.
3. Fix GitHub Actions billing, because CI didn't start on PR #1.
