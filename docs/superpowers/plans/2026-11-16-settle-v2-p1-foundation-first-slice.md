# Settle V2 Phase 1: Foundation and First Slice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new TypeScript monorepo in which a person can sign up, share a payment link, receive a stablecoin payment on Base, see it arrive, and both sides hold a receipt with a serial and a Mark. Proven end to end on fake providers.

**Architecture:**
- **Shape:** a modular monolith with ports and adapters.
- **Packages:**
  - `contracts`: types and schemas.
  - `domain`: pure rules.
  - `application`: use cases that talk only to `ports`.
  - `persistence`: Postgres and the outbox.
  - Adapters: `fakes`, `adapter-evm` and `adapter-onswitch`.
- **Apps:**
  - `api` (Hono) and `worker` (outbox consumer and chain polling) compose them.
  - `web` (Next.js) renders the locked design.
- **Money:** credits come only from confirmed on-chain transfers, posted as balanced, idempotent journal entries.

**Tech Stack:**

| Area | Choice |
|---|---|
| Runtime | Node ≥ 22 (24 local) |
| Workspace | pnpm 10, Turborepo 2 |
| Language | TypeScript 5 (strict, `NodeNext`) |
| Validation | zod 3.x (3.25, pinned in every package that uses it) |
| API | Hono 4 + `@hono/node-server` |
| Database | Drizzle ORM + drizzle-kit, `postgres` (porsager) driver, PostgreSQL 17 in Docker |
| IDs | `uuidv7` |
| Web | Next.js 15 (App Router), React 19 |
| Tests | Vitest 3, Playwright |
| Lint and boundaries | ESLint 9 flat config with typescript-eslint, dependency-cruiser |

**Spec:** `docs/superpowers/specs/2026-11-16-settle-v2-build-design.md`, read with `docs/v2/vision.md`, `docs/v2/design/LOCKED.md`, `docs/v2/onswitch-capabilities.md` and `docs/v2/onswitch-audit.md`. All of these are copied into the new repo in Task 1.

## Global Constraints

**Repository**
- Repo root: `/Users/dev/Workspace/settle-v2` (new git repo, branch `main`, then work on `p1-foundation`). V1 (`settle-prod`) is never modified by this plan, except to read the docs.
- Dependency rule, enforced by dependency-cruiser in CI: `contracts ← domain ← application ← {persistence, adapter-*, fakes} ← apps/*`.
  - `ports` may depend only on `contracts`.
  - `domain` and `application` never import `persistence`, `adapter-*`, `fakes` or any app.
  - Provider names (`onswitch`) appear only inside `packages/adapter-onswitch` and the composition roots.

**Money**
- Amounts are integer minor units, as `bigint`:
  - USD in micro-units (6 decimals)
  - NGN in kobo
  - Floats never hold money.
- Balances come only from postings. There is no code path that sets a balance.
- Ledger currency is `USD` for all Phase 1 accounts. Holder accounts are per asset: `holder:{provider}:{providerAccountId}:{ASSET}`.
- Supported assets for credit: `USDC` and `USDT` only. Phase 1 enables `base` + `USDC` only.
- Credits are keyed `deposit:{chain}:{txHash}:{logIndex}`, with `txHash` lowercased.
- Required confirmations: `base: 12` **(my call)**.

**External calls**
- Every external call returns `Outcome<T>` = `ok` | `rejected` | `unknown`.
- A money-moving call that returns `unknown` is never retried automatically.
- Webhooks are verified over raw bytes: `x-switch-signature` = hex HMAC-SHA256(service key, raw body). They only create hints and never post to the ledger.

**Sessions and codes**
- Sessions: a 32-byte random token, base64url. Only its SHA-256 is stored. 30-day absolute expiry.
- Web cookie `settle_session`: `HttpOnly; Secure; SameSite=Lax; Path=/`. Mobile sends `Authorization: Bearer <token>`.
- No route accepts a user id from the client.
- Sign-in codes:
  - 6 digits, stored as HMAC-SHA256(`CODE_PEPPER`, code)
  - 10-minute expiry, 5 attempts, single use
  - at most 3 codes per contact per 15 minutes, and 10 code requests per IP per hour
- Usernames: `^[a-z][a-z0-9_]{2,19}$`, lowercased. Reserved: `admin api app about check help legal login pay pricing privacy r security settle signin signup support terms www`.

**Public data and receipts**
- Public pages expose only: display name, username, `verifiedBank: true`, member-since month, and Mark seed (= username).
- Receipt serial format: `STL-` + 4 Crockford base32 characters (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`) + `-` + 4 digits, e.g. `STL-4Q7K-2291`.

**Copy and design (LOCKED.md)**
- Geist only. Black and white, Paper light palette, and the dark palette, as tokens.
- No icons. No crypto words except behind "Paying from a crypto wallet?" on the payer side. Never name providers in the UI.
- Domain `settleme.cash`: links are `settleme.cash/<username>`, receipts are `settleme.cash/r/<serial>`.

**Process**
- Commit after every task, with conventional commit messages, ending with the `Co-Authored-By` line from the session.

## Review Focus

1. **The same deposit is reported several times, in any order** (provider webhook, indexer poll and a manual replay at once). The user is credited exactly once. Test: Task 12, `credits once under concurrent duplicate hints`.
2. **A token with different decimals, or an unknown token contract, sends to a user's address** (for example an 18-decimal token, or a look-alike "USDC" contract). It is never credited, or credited at the wrong scale. Test: Task 7, `ignores unknown token contracts` and `scales by registry decimals`.
3. **An EVM address arrives in checksum or upper case** from the provider, the indexer or the payer. It still matches the user. Test: Task 10, `stores EVM addresses lowercased`, and Task 12, `matches mixed-case recipient`.
4. **A transfer is seen before it has 12 confirmations, or disappears in a reorg.** It is not credited until confirmed, and an unconfirmed one that vanishes is never credited. Test: Task 12, `waits for confirmations` and `drops vanished unconfirmed transfer`.
5. **Two people claim the same username, or the same contact signs up twice, concurrently.** Exactly one account is created; the other gets `USERNAME_TAKEN` or the existing account. Test: Task 10, `concurrent sign-up with same username yields one user`.

---

## File Structure

```
settle-v2/
  package.json  pnpm-workspace.yaml  turbo.json  tsconfig.base.json  eslint.config.js
  .dependency-cruiser.cjs  vitest.workspace.ts  docker-compose.yml  .env.example  .github/workflows/ci.yml
  docs/            spec, roadmap, plans, v2 docs, design prototypes (copied), adr/0001..0007
  packages/
    contracts/src/   money.ts ids.ts outcome.ts errors.ts chains.ts api.ts index.ts
    domain/src/      ledger/{accounts.ts,entry.ts} username.ts serial.ts intents/match.ts confirmations.ts
    ports/src/       providers.ts (WalletProvider, ChainObserver, BankDirectory, KeyVault, Notifier)
                     system.ts (Clock, IdGen, Random) repos.ts (UnitOfWork + repo interfaces)
    application/src/ identity/{codes.ts,sessions.ts,signup.ts} links/{links.ts,intents.ts}
                     deposits/{recordDeposit.ts,observe.ts} receipts/receipts.ts wallets/provision.ts
    persistence/src/ db.ts schema/*.ts migrations/ repos/*.ts uow.ts outbox.ts test/harness.ts
    fakes/src/       fakeWallet.ts fakeChain.ts fakeBanks.ts fakeVault.ts fakeNotifier.ts conformance/*.ts
    adapter-evm/src/ rpc.ts tokens.ts observer.ts
    adapter-onswitch/src/ http.ts banks.ts wallet.ts webhook.ts fixtures/*.json
    config/src/      env.ts
    (observability: not created in Phase 1. Logging and redaction arrive with Phase 2's production footing.)
    ui/src/          tokens.css mark.ts roll.ts components/*.tsx
  apps/
    api/src/         main.ts compose.ts middleware/{session.ts,errors.ts,rawBody.ts} routes/*.ts
    worker/src/      main.ts compose.ts handlers/*.ts loops/chainPoll.ts
    web/             app/(app)/..., app/[username]/page.tsx, app/r/[serial]/page.tsx, e2e/*.spec.ts
```

---

### Task 1: Repository and toolchain

**Files:**
- Create: all root files listed above
- Create: `packages/*/package.json` and `tsconfig.json` for every package, each with an `src/index.ts` exporting nothing yet
- Create: `apps/api`, `apps/worker` and `apps/web` skeletons
- Create: `docs/` by copying from `settle-prod`: `docs/v2/**`, `docs/superpowers/specs/*`, `docs/superpowers/plans/*`
- Test: `packages/contracts/src/smoke.test.ts`, `tools/depcruise.test.ts`

**Interfaces:**
- Produces:
  - Workspace scripts: `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm depcruise`, `pnpm db:up`, `pnpm db:down`
  - Package names: `@settle/{contracts,domain,ports,application,persistence,fakes,adapter-evm,adapter-onswitch,config,ui}` (an empty `observability` package was created and later deleted; see the note in the tree above), `@settle/api`, `@settle/worker`, `@settle/web`

- [ ] **Step 1:** Run `git init` in `/Users/dev/Workspace/settle-v2`, then copy in the docs listed above.
- [ ] **Step 2:** Write the root config files:
  - `pnpm-workspace.yaml` covering `packages/*` and `apps/*`
  - `turbo.json` with tasks `build` (`dependsOn: ["^build"]`), `typecheck`, `lint` and `test`
  - `tsconfig.base.json` with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `module`/`moduleResolution` `NodeNext`, target `ES2023`
  - `docker-compose.yml` with `postgres:17`, port `54329`, db `settle`, user and password `settle`
  - `.env.example` with `DATABASE_URL=postgres://settle:settle@localhost:54329/settle`, `CODE_PEPPER=`, `PROVIDERS=fake`, `WEB_ORIGIN=http://localhost:3000`, `API_PORT=4000`, `EVM_RPC_BASE=`, `ONSWITCH_BASE_URL=https://api.onswitch.xyz`, `ONSWITCH_API_KEY=`
- [ ] **Step 3: Write the failing tests.**
  - `smoke.test.ts` asserts `1n + 1n === 2n`.
  - `tools/depcruise.test.ts` runs dependency-cruiser over a fixture in which `packages/domain/src/__violation__.ts` imports `@settle/persistence`, and expects a non-zero exit with rule name `domain-is-pure`. The fixture lives under `tools/fixtures/` and is excluded from the real run.
- [ ] **Step 4:** Run `pnpm test`. Expected: depcruise test FAILS (no config yet).
- [ ] **Step 5:** Write `.dependency-cruiser.cjs` with these forbidden rules:
  - `domain-is-pure`
  - `application-no-infra`
  - `ports-only-contracts`
  - `no-provider-names-outside-adapter`: path match `adapter-onswitch`, allowed only from `apps/*/src/compose.ts`
  - `no-circular`
  
  Then write `eslint.config.js` (typescript-eslint strict) and `.github/workflows/ci.yml`. CI runs `pnpm install --frozen-lockfile`, `pnpm db:up`, then `pnpm turbo build typecheck lint test` and `pnpm depcruise`.
- [ ] **Step 6:** Run `pnpm db:up && pnpm turbo typecheck lint test && pnpm depcruise`. Expected: all PASS.
- [ ] **Step 7:** Commit with the message `chore: scaffold settle v2 monorepo`.

---

### Task 2: Contracts (money, IDs, outcomes, errors, chains)

**Files:**
- Create: `packages/contracts/src/{money,ids,outcome,errors,chains,index}.ts`
- Test: `packages/contracts/src/money.test.ts`, `chains.test.ts`

**Interfaces:**
- Produces:
  - `type Usd = bigint & { readonly __usd: unique symbol }`. Also `usd(micros: bigint): Usd`, `parseUsd(input: string): Usd` (throws `MoneyParseError`), `formatUsd(v: Usd): string`, `addUsd`, `subUsd`, `USD_ZERO`.
  - `type Ngn = bigint & { readonly __ngn: unique symbol }`. Also `formatNgn(v: Ngn): string`.
  - `type Outcome<T> = { kind: "ok"; value: T } | { kind: "rejected"; code: string; message: string } | { kind: "unknown"; evidence: string }`, with helpers `ok(v)`, `rejected(code, message)`, `unknown(evidence)`.
  - `ErrorCode`, a string union: `UNAUTHENTICATED | FORBIDDEN | VALIDATION | RATE_LIMITED | CODE_INVALID | CODE_EXPIRED | USERNAME_TAKEN | USERNAME_INVALID | BANK_ACCOUNT_UNRESOLVED | NOT_FOUND | CONFLICT | PROVIDER_UNAVAILABLE`.
  - `type Chain = "base" | "ethereum" | "bsc" | "solana"`, `type Asset = "USDC" | "USDT"`, `type ChainAddress = { chain: Chain; address: string }`, and `normalizeAddress(chain: Chain, address: string): string` (lowercases for EVM chains, unchanged for solana).
  - `newId(): string` (uuidv7).

- [ ] **Step 1: Write the failing tests.**
  - `parseUsd("400") === 400_000_000n`
  - `parseUsd("1648.5") === 1_648_500_000n`
  - `parseUsd("0.000001") === 1n`
  - `parseUsd("0.0000001")` throws (more than 6 decimals)
  - `parseUsd("-1")` and `parseUsd("1e3")` throw
  - `formatUsd(usd(1_648_500_000n)) === "$1,648.50"`
  - `formatUsd(usd(5_000n)) === "$0.01"` (display rounds half up to cents)
  - `formatUsd(usd(4_999n)) === "$0.00"`
  - `formatNgn(57_154_000n as Ngn) === "₦571,540.00"`
  - `normalizeAddress("base", "0xAbC") === "0xabc"`
  - `normalizeAddress("solana", "9HAMdn") === "9HAMdn"`
- [ ] **Step 2:** Run `pnpm --filter @settle/contracts test`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement the listed exports. `parseUsd` uses regex `^\d+(\.\d{1,6})?$`. Formatting uses `bigint` arithmetic only, never `Number`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(contracts): money, outcome, chain types`.

---

### Task 3: Domain ledger rules

**Files:**
- Create: `packages/domain/src/ledger/{accounts,entry}.ts`
- Test: `packages/domain/src/ledger/entry.test.ts`

**Interfaces:**
- Consumes: `Usd` (Task 2).
- Produces:
  - `type AccountKind = "user_available" | "user_reserved" | "holder" | "settle_fees" | "settle_network_costs" | "settle_asset_conversion" | "external"`
  - `type NormalSide = "debit" | "credit"`. Kinds `holder` and `settle_network_costs` are debit-normal; the rest are credit-normal.
  - `accountKey` builders:
    - `userAvailable(userId)` → `user:{id}:available`
    - `holder(provider, providerAccountId, asset)` → `holder:{p}:{id}:{ASSET}`
    - `settleFees()` → `settle:fees`
  - `type Posting = { accountKey: string; amount: bigint }`. Positive is a debit, negative a credit; currency is implied `USD` in Phase 1.
  - `type JournalDraft = { kind: "deposit" | "adjustment" | "opening_balance"; idempotencyKey: string; postings: Posting[]; cause: Record<string, string> }`
  - `draftEntry(d: JournalDraft): JournalDraft` validates and throws `UnbalancedEntryError` or `EmptyEntryError`.
  - `depositEntry(args: { userId; provider; providerAccountId; asset; chain; txHash; logIndex: number; amount: Usd }): JournalDraft` produces `Dr holder +amount` and `Cr user_available −amount`, keyed `deposit:{chain}:{txHash lowercased}:{logIndex}`.
  - `displayBalance(kind: AccountKind, sum: bigint): bigint` returns sum for debit-normal kinds and −sum for credit-normal ones.

- [ ] **Step 1: Write the failing tests.**
  - `draftEntry` with postings `+5`/`−4` throws `UnbalancedEntryError`.
  - Empty postings throw `EmptyEntryError`.
  - A zero-amount posting throws.
  - `depositEntry({... txHash: "0xABC", logIndex: 3, amount: usd(400_000_000n)})` has `idempotencyKey === "deposit:base:0xabc:3"`, postings summing to `0n`, and `displayBalance("user_available", -400_000_000n) === 400_000_000n`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement the listed functions as pure code with no I/O.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(domain): ledger posting rules`.

---

### Task 4: Persistence harness and ledger tables

**Files:**
- Create:
  - `packages/persistence/src/{db.ts,uow.ts}`
  - `schema/ledger.ts`
  - `repos/ledgerRepo.ts`
  - `migrations/0001_ledger.sql` (generated, plus the hand-written trigger SQL)
  - `test/harness.ts`
- Create: `packages/ports/src/repos.ts` (the `LedgerRepo` and `UnitOfWork` parts)
- Test: `packages/persistence/src/repos/ledgerRepo.test.ts`

**Interfaces:**
- Consumes: `JournalDraft`, `AccountKind` (Task 3).
- Produces, in `ports/repos.ts`:
  - `interface UnitOfWork { run<T>(fn: (r: Repos) => Promise<T>): Promise<T> }`. This is one serializable-safe transaction: READ COMMITTED plus explicit locks.
  - `interface Repos { ledger: LedgerRepo; outbox: OutboxRepo; /* later tasks extend this */ }`
  - `interface LedgerRepo`:
    - `ensureAccount(key: string, kind: AccountKind): Promise<void>`
    - `post(d: JournalDraft): Promise<{ entryId: string; created: boolean }>`
    - `balance(key: string): Promise<bigint>` (display balance)
    - `entriesFor(key: string, limit: number): Promise<Array<{ entryId; kind; amount: bigint; createdAt: Date; cause }>>`
- Produces, in persistence:
  - `createDb(url): Db`
  - `createUnitOfWork(db): UnitOfWork`
  - test helper `useTestDb(): { db: Db; uow: UnitOfWork }`. It creates `settle_test_${VITEST_POOL_ID}` from a migrated template once, and truncates all tables `beforeEach`.

**Tables:**
- `ledger_accounts(key pk, kind, normal_side, currency default 'USD', created_at)`
- `journal_entries(id uuid pk, kind, idempotency_key unique, cause jsonb, created_at)`
- `postings(id bigserial, entry_id fk, account_key fk, amount numeric(38,0) not null check (amount <> 0))`
- `account_balances(account_key pk, sum numeric(38,0))`

**Database rules (in the migration):**
- A `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` on `postings` raises if `sum(amount)` per `entry_id` ≠ 0.
- An `AFTER INSERT` trigger on `postings` upserts `account_balances`.
- `REVOKE UPDATE, DELETE ON journal_entries, postings FROM PUBLIC`. The app role `settle_app` is created in the migration and used by `createDb`.

- [ ] **Step 1: Write the failing tests.**
  - `posts a balanced deposit and projects balances`: user available reads `400_000_000n`, holder reads `400_000_000n`.
  - `same idempotency key is a no-op`: the second `post` returns `created: false` with the same `entryId`, and the balance is unchanged.
  - `concurrent posts with the same key create one entry`: `Promise.all` of 10 `uow.run(r => r.ledger.post(d))` leaves `count(journal_entries) === 1`.
  - `database rejects an unbalanced entry inserted directly`: raw SQL insert of a `+5` posting only, then commit, rejects.
  - `app role cannot update postings`: raw `UPDATE postings` as `settle_app` rejects.
- [ ] **Step 2:** Run `pnpm db:up && pnpm --filter @settle/persistence test`. Expected: FAIL.
- [ ] **Step 3:** Implement the schema, migrations, `LedgerRepo` and `UnitOfWork`. `post` uses `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`; when no row comes back, it selects the existing id.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(persistence): append-only double-entry ledger`.

---

### Task 5: Outbox

**Files:**
- Create: `packages/persistence/src/outbox.ts`, `schema/outbox.ts`, `migrations/0002_outbox.sql`
- Modify: `packages/ports/src/repos.ts`
- Test: `packages/persistence/src/outbox.test.ts`

**Interfaces:**
- Produces, in ports:
  - `interface OutboxRepo { enqueue(m: { topic: string; key: string; payload: unknown; availableAt?: Date }): Promise<void> }`. `key` is unique per topic; a duplicate enqueue is a no-op.
- Produces, in persistence:
  - `claimBatch(db, opts: { limit: number; leaseMs: number; workerId: string }): Promise<OutboxMessage[]>` (`FOR UPDATE SKIP LOCKED`; sets `leased_until`)
  - `complete(db, id)`
  - `fail(db, id, error: string, opts: { maxAttempts: number })`. Backoff is `min(2^attempts × 1s, 15 min)`; when the attempt count reaches `maxAttempts`, it sets `status = 'dead'`.
  - `type OutboxMessage = { id: string; topic: string; key: string; payload: unknown; attempts: number }`.

**Table:** `outbox(id, topic, key, payload jsonb, status in ('pending','done','dead'), attempts, available_at, leased_until, last_error, created_at, unique(topic,key))`.

- [ ] **Step 1: Write the failing tests.**
  - `enqueue inside a rolled-back transaction leaves nothing`.
  - `duplicate topic+key enqueues once`.
  - `two concurrent claimers never receive the same message`: 50 messages, 2 claimers in a loop; the union has 50 distinct ids and the intersection is empty.
  - `fail backs off and dead-letters at maxAttempts=3`.
  - `expired lease is claimable again`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement the outbox.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(persistence): transactional outbox`.

---

### Task 6: Provider ports, fakes and the conformance suite

**Files:**
- Create: `packages/ports/src/{providers,system}.ts`
- Create: `packages/fakes/src/{fakeWallet,fakeChain,fakeBanks,fakeVault,fakeNotifier,index}.ts`
- Create: `packages/fakes/src/conformance/{chainObserver,bankDirectory,walletProvider}.ts`
- Test: `packages/fakes/src/fakes.test.ts`

**Interfaces:**
- Produces, in ports (exact):
  ```ts
  interface SecretHandoff { reveal(): string } // toJSON/toString/inspect throw or return "[secret]"
  interface WalletManifest { provider: string; receive: Array<{ chain: Chain; assets: Asset[] }>; createAccountRetrySafe: boolean }
  interface WalletProvider {
    manifest: WalletManifest;
    createAccount(i: { userId: string; label: string }): Promise<Outcome<{ providerAccountId: string; addresses: ChainAddress[]; key: SecretHandoff | null }>>;
    balances(providerAccountId: string): Promise<Outcome<Array<{ chain: Chain; asset: Asset; amount: Usd }>>>;
  }
  interface ObservedTransfer { chain: Chain; txHash: string; logIndex: number; tokenContract: string; asset: Asset | null;
    from: string; to: string; rawAmount: bigint; amount: Usd | null; blockNumber: bigint; confirmations: number }
  interface ChainObserver {
    transfersInTx(chain: Chain, txHash: string): Promise<Outcome<ObservedTransfer[] | "not_found">>;
    transfersTo(chain: Chain, addresses: string[], fromBlock: bigint): Promise<Outcome<{ transfers: ObservedTransfer[]; scannedTo: bigint }>>;
  }
  interface BankDirectory { banks(): Promise<Outcome<Array<{ code: string; name: string }>>>;
    resolveAccount(i: { bankCode: string; accountNumber: string }): Promise<Outcome<{ accountName: string }>> }
  interface KeyVault { escrow(ref: string, key: SecretHandoff): Promise<Outcome<void>> }
  interface Notifier { send(m: { channel: "sms" | "email"; to: string; template: "sign_in_code" | "payment_received"; data: Record<string, string> }): Promise<Outcome<void>> }
  interface Clock { now(): Date } interface IdGen { id(): string } interface RandomSource { bytes(n: number): Uint8Array; digits(n: number): string }
  ```
- Produces, in fakes:
  - `FakeChain`, with test controls `emit(t: Partial<ObservedTransfer> & { to: string; amount: Usd })` returning the transfer, `confirm(txHash, n)`, `vanish(txHash)`, and `setHead(block: bigint)`.
  - `FakeWallet`, which creates deterministic `0x`-prefixed 40-hex addresses on `base` and a key.
  - `FakeBanks`, seeded with `{ "058": "GTBank", "044": "Access Bank" }`. Account `0123456789` resolves to `ADA OKONKWO`; everything else is `rejected("BANK_ACCOUNT_UNRESOLVED")`; account `0000000000` returns `unknown`.
  - `FakeVault`, `FakeNotifier` (records `sent[]`), `FixedClock` and `SeqIds`.
  - All fakes are backed by Postgres schema `fake` when constructed with a `Db`, so api, worker and Playwright share their state. Otherwise they use in-memory state.
  - Conformance suites `describeChainObserverConformance(name, makeObserver, controls)` and `describeBankDirectoryConformance(...)` are exported for the real adapters to reuse.

- [ ] **Step 1: Write the failing tests.** Run both conformance suites against the fakes, plus:
  - `SecretHandoff is not serialisable`: `JSON.stringify({ k })` contains no key material, and `String(k) === "[secret]"`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement the ports and fakes.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(ports): provider ports, fakes, conformance suites`.

---

### Task 7: EVM ChainObserver adapter (Base)

**Files:**
- Create: `packages/adapter-evm/src/{rpc,tokens,observer,index}.ts`
- Create: `packages/adapter-evm/src/fixtures/*.json` (recorded RPC responses)
- Test: `packages/adapter-evm/src/observer.test.ts`

**Interfaces:**
- Consumes: the `ChainObserver` port and conformance suite (Task 6).
- Produces:
  - `createEvmObserver(cfg: { rpc: Partial<Record<Chain, string>>; fetch?: typeof fetch }): ChainObserver`
  - `TOKENS: ReadonlyArray<{ chain: Chain; asset: Asset; contract: string; decimals: number; enabled: boolean }>`. Phase 1 has one enabled entry: `{ chain: "base", asset: "USDC", contract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6, enabled: true }`.
  - `toUsd(rawAmount: bigint, decimals: number): Usd`. It floors toward zero for decimals > 6.

**Behaviour:**
- `transfersInTx` uses `eth_getTransactionReceipt` and `eth_blockNumber`. It parses ERC-20 `Transfer` logs (topic `0xddf252ad…3ef`); `confirmations = head − block + 1`.
- `transfersTo` uses `eth_getLogs` with that topic and `topics[2]` = padded recipients, chunked to 2,000 blocks and 50 addresses.
- Logs from contracts not in `TOKENS` come back with `asset: null`, `amount: null`.

- [ ] **Step 1: Record fixtures** from `https://base-rpc.publicnode.com` for any 3 Base USDC transfers (any public Base USDC transaction works, for example the latest ones on the USDC contract), plus one transaction with a non-USDC ERC-20 transfer. Save the raw JSON-RPC responses. Fixtures contain only public chain data.
- [ ] **Step 2: Write the failing tests.**
  - `parses a USDC transfer from a recorded receipt`: asset `USDC`, `amount` equal to the raw amount at 6 decimals, recipient lowercased.
  - `ignores unknown token contracts`: a fixture log from another contract gives `asset: null`, `amount: null`.
  - `scales by registry decimals`: `toUsd(1_000_000_000_000_000_000n, 18) === 1_000_000n`.
  - `tx not found returns "not_found"`.
  - `RPC timeout returns unknown`.
  - Also run the conformance suite against a fixture-backed fetch.
  - `token registry is real`: gated on `EVM_RPC_BASE` being set, this calls `decimals()` and `symbol()` on each enabled contract and asserts they match.
- [ ] **Step 3:** Run the tests. Expected: FAIL.
- [ ] **Step 4:** Implement the adapter: hand-rolled JSON-RPC over `fetch` with a 10-second deadline, and no web3 library.
- [ ] **Step 5:** Run the tests. Expected: PASS.
- [ ] **Step 6:** Commit with the message `feat(adapter-evm): ChainObserver over JSON-RPC`.

---

### Task 8: OnSwitch adapter (banks, wallet, webhooks)

**Files:**
- Create: `packages/adapter-onswitch/src/{http,banks,wallet,webhook,index}.ts`
- Create: `packages/adapter-onswitch/src/fixtures/*.json`
- Create: `packages/adapter-onswitch/tools/scrub.ts`
- Test: `packages/adapter-onswitch/src/*.test.ts`

**Interfaces:**
- Consumes: ports (Task 6).
- Produces:
  - `createOnSwitch(cfg: { baseUrl: string; apiKey: string; fetch?: typeof fetch; clock?: Clock }): { banks: BankDirectory; wallet: WalletProvider }`
  - `verifyOnSwitchWebhook(raw: Uint8Array, signatureHex: string | undefined, key: string): boolean`. This uses a timing-safe compare.
  - `onSwitchWebhookToHints(raw: Uint8Array): ProviderHint[]`. `ProviderHint` is declared in ports as `{ kind: "deposit"; chain: Chain; txHash: string } | { kind: "payment_status"; reference: string }`.

**Behaviour:**
- The HTTP client sends header `x-service-key`. It has a token bucket of 5 requests per second, a 10-second deadline, and parses JSON with zod schemas. Results map as follows:
  - 2xx → `ok`
  - 4xx → `rejected`, with the provider message
  - timeout, network error or 5xx → `unknown`
- `wallet.createAccount` → `POST /wallet/create { name }`.
  - It maps `address.BASE`/`ETHEREUM`/`BSC`/`SOLANA` to `ChainAddress[]` (EVM lowercased).
  - `private_key` is wrapped in a `SecretHandoff` immediately and never logged.
  - `manifest.createAccountRetrySafe = true`.
- `balances` → `GET /wallet/{id}/balance`, summing **only** `breakdown[]` ids matching `/:(usdc|usdt)$/` at their human-readable amounts.
- Webhook mapping:
  - Wallet `RECEIVE` payload with `request.asset = "base:usdc"` and `request.hash` → a deposit hint on `base`.
  - Payment objects → `payment_status` with their `reference`.

- [ ] **Step 1:** Write `tools/scrub.ts`. It replaces names, account numbers, emails, phones, private keys and wallet ids with fixed fakes, and keeps structure and amounts. Generate fixtures from the recorded responses in `/private/tmp/claude-502/-Users-dev-Workspace-settle-prod/67af0a75-7292-4ab0-a55e-14499b09d25b/scratchpad/onswitch-probe/{r,s,l}/`. If that folder has been cleared, hand-write fixtures from the shapes in `docs/v2/onswitch-capabilities.md` §11–13. The fixtures needed are: institutions, lookup, wallet create (sandbox), balance, and a RECEIVE webhook body with its real signature. Re-sign the scrubbed body with the test key `test_key` so the signature test is real.
- [ ] **Step 2: Write the failing tests.**
  - `verifies signature over raw bytes, not re-serialised JSON`. A body with spaces verifies; `JSON.stringify(JSON.parse(body))` with the same signature does not.
  - `rejects missing or wrong signature`.
  - `balance ignores ETH gas token`: a fixture with ETH, USDC and USDT sums to USDC+USDT only.
  - `private key never appears in logs`: capture the logger and assert no fixture key substring.
  - `5xx and timeout map to unknown; 400 maps to rejected`.
  - `RECEIVE webhook yields deposit hint with lowercased hash`.
  - Also run the BankDirectory conformance suite against the fixtures.
- [ ] **Step 3:** Run the tests. Expected: FAIL.
- [ ] **Step 4:** Implement the adapter.
- [ ] **Step 5:** Run the tests. Expected: PASS.
- [ ] **Step 6:** Commit with the message `feat(adapter-onswitch): banks, wallet, webhook verification`.

---

### Task 9: Identity: sign-in codes and sessions

**Files:**
- Create: `packages/application/src/identity/{codes,sessions}.ts`
- Create: `packages/persistence/src/{schema/identity.ts,repos/identityRepo.ts}`, `migrations/0003_identity.sql`
- Modify: `ports/repos.ts`
- Test: `packages/application/src/identity/*.test.ts`. These are integration tests against `useTestDb`.

**Interfaces:**
- Produces:
  - `type Contact = { kind: "email" | "phone"; value: string }`. Email is lowercased and trimmed. Phone is E.164 (`^\+[1-9]\d{7,14}$`).
  - `requestCode(deps, i: { contact: Contact; ip: string }): Promise<Outcome<{ sent: true }>>`. Rate limits are per the Global Constraints. It sends the `sign_in_code` template through `Notifier`.
  - `verifyCode(deps, i: { contact: Contact; code: string; ip: string; userAgent: string }): Promise<Outcome<{ kind: "session"; token: string; userId: string } | { kind: "signup"; ticket: string }>>`.
  - `resolveSession(deps, token: string): Promise<{ userId: string; sessionId: string } | null>`.
  - `revokeSession(deps, sessionId)`.
  - `deps = { uow: UnitOfWork; clock: Clock; random: RandomSource; notifier: Notifier; pepper: string }`.

**Tables:**
- `users(id, username unique, display_name, tier int default 1, wallet_status in ('pending','ready','needs_review'), created_at)`
- `contacts(kind, value, user_id, unique(kind,value))`
- `sign_in_codes(id, contact_kind, contact_value, code_hmac, expires_at, attempts, used_at, created_at)`
- `sessions(id, user_id, token_sha256 unique, user_agent, created_at, expires_at, revoked_at)`
- `signup_tickets(token_sha256 pk, contact_kind, contact_value, expires_at (30 min), used_at)`
- `rate_events(bucket, at)`

- [ ] **Step 1: Write the failing tests.**
  - `known contact gets a session; unknown gets a signup ticket`.
  - `code expires after 10 minutes` (FixedClock).
  - `sixth wrong attempt fails even with the right code`.
  - `code is single-use`.
  - `fourth code request in 15 minutes is RATE_LIMITED`.
  - `stored session holds only the sha256 of the token`.
  - `revoked or expired session resolves to null`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Compare HMACs with `crypto.timingSafeEqual`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(identity): server-enforced codes and opaque sessions`.

---

### Task 10: Sign-up and wallet provisioning

**Files:**
- Create: `packages/domain/src/username.ts`
- Create: `packages/application/src/identity/signup.ts`, `wallets/provision.ts`
- Create: `persistence/src/{schema/accounts.ts,repos/accountRepo.ts}`, `migrations/0004_accounts.sql`
- Test: `domain/src/username.test.ts`, `application/src/identity/signup.test.ts`, `wallets/provision.test.ts`

**Interfaces:**
- Consumes:
  - `verifyCode` ticket (Task 9)
  - `BankDirectory`, `WalletProvider`, `KeyVault` (Task 6)
  - `OutboxRepo` (Task 5)
  - `LedgerRepo.ensureAccount` (Task 4)
- Produces:
  - `validateUsername(raw: string): { ok: true; username: string } | { ok: false; code: "USERNAME_INVALID" }`
  - `signUp(deps, i: { ticket: string; username: string; bankCode: string; accountNumber: string; ip: string; userAgent: string }): Promise<Outcome<{ token: string; userId: string }>>`. It:
    - resolves the bank on the server (the client never supplies a name)
    - sets `display_name` to the resolved account name in title case
    - creates `users`, `contacts`, `bank_accounts(verified = true)` and the `user:{id}:available` account
    - enqueues `wallet.provision` with key `user:{id}`, all in one transaction
    - then creates a session
  - `provisionWallet(deps, userId): Promise<"ready" | "retry" | "needs_review">`. It calls `createAccount`, escrows the key through `KeyVault` **before** saving the account, and stores `wallet_accounts(user_id, provider, provider_account_id)` and `wallet_addresses(chain, address lowercased, user_id, provider_account_id, unique(chain,address))`. It ensures `holder:{provider}:{id}:USDC` and `:USDT` accounts, and sets `wallet_status = 'ready'`. If escrow fails, it returns `needs_review` and stores nothing.
  - `public_profiles` view: `username, display_name, verified_bank, member_since = date_trunc('month', created_at)`.

- [ ] **Step 1: Write the failing tests.**
  - The username table: `"Ada"`→`"ada"`, `"a"` invalid, `"settle"` invalid (reserved), `"9ada"` invalid, `"ada_okonkwo"` valid, a 21-character name invalid.
  - `sign-up uses the bank's name, not the client's`.
  - `unresolvable account is BANK_ACCOUNT_UNRESOLVED and creates nothing`.
  - `concurrent sign-up with same username yields one user` (10 parallel tickets, same username).
  - `ticket can be used once`.
  - `provision escrows the key before storing the account`: with a vault that rejects, `wallet_accounts` stays empty and the result is `needs_review`.
  - `stores EVM addresses lowercased`.
  - `provision is idempotent per user`: two runs give one `wallet_accounts` row.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(identity): sign-up with verified bank and wallet provisioning`.

---

### Task 11: Payment links, payer intents and matching

**Files:**
- Create: `packages/domain/src/intents/match.ts`
- Create: `packages/application/src/links/{links,intents}.ts`
- Create: `persistence/src/{schema/links.ts,repos/linkRepo.ts}`, `migrations/0005_links.sql`
- Test: `domain/src/intents/match.test.ts`, `application/src/links/*.test.ts`

**Interfaces:**
- Produces:
  - `type PaymentLink = { id; userId; slug: string | null; amount: Usd | null; note: string | null; expiresAt: Date | null; status: "open" | "paid" | "closed" }`. A `null` slug is the user's default link `settleme.cash/<username>`.
  - `createLink(deps, userId, i: { amount?: Usd; note?: string (≤ 80 chars); expiresAt?: Date })`, `listLinks(deps, userId)`, `closeLink(deps, userId, linkId)`.
  - `createIntent(deps, i: { username: string; linkId?: string; payerName: string (1–60); note?: string (≤ 80); amount: Usd }): Promise<Outcome<{ intentId: string; addresses: ChainAddress[]; expiresAt: Date }>>`. The window is 2 hours, and it returns only addresses whose chain/asset is in the wallet manifest **and** enabled in `TOKENS`.
  - `matchIntent(open: Array<{ id; amount: Usd; createdAt: Date; expiresAt: Date }>, deposit: { amount: Usd; at: Date }): string | null`. This is pure: it returns the oldest intent with an exactly equal amount whose window contains `at`, or `null`.

- [ ] **Step 1: Write the failing tests.**
  - `matches exact amount within window`.
  - `ignores amount off by one micro`.
  - `picks the oldest of two equal intents`.
  - `expired intent does not match`.
  - `createIntent for unknown username is NOT_FOUND`.
  - `intent exposes only enabled base USDC address`.
  - `closed link rejects new intents`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(links): payment links and payer intents`.

---

### Task 12: Deposits and receipts

**Files:**
- Create: `packages/domain/src/{serial,confirmations}.ts`
- Create: `packages/application/src/deposits/{recordDeposit,observe}.ts`, `receipts/receipts.ts`
- Create: `persistence/src/{schema/deposits.ts,repos/depositRepo.ts}`, `migrations/0006_deposits.sql`
- Test: `domain/src/serial.test.ts`, `application/src/deposits/*.test.ts`

**Interfaces:**
- Consumes: `ChainObserver`, `depositEntry`, `matchIntent`, `OutboxRepo`, `LedgerRepo`.
- Produces:
  - `newSerial(random: RandomSource): string` and `isSerial(s): boolean`
  - `REQUIRED_CONFIRMATIONS: Record<Chain, number>`, with `base: 12`
  - `handleDepositHint(deps, h: { chain: Chain; txHash: string }): Promise<"credited" | "pending" | "ignored" | "unknown">`. It fetches `transfersInTx` and, for each transfer to a known address:
    - fewer than the required confirmations → `pending`, and re-enqueue the hint with `availableAt = now + 30s`
    - `asset === null` or not enabled → record `deposits.status = 'unsupported'` and do not credit
    - otherwise, in one transaction:
      - post `depositEntry`
      - insert `deposits(chain, tx_hash, log_index unique, user_id, amount, status 'credited', entry_id, intent_id)`
      - match an intent and create `receipts(serial unique, deposit_id, user_id, link_id, intent_id, payer_name, amount, created_at)`
      - mark a fixed-amount link `paid`
      - enqueue `notify.payment_received` keyed by the deposit
    - `not_found` for more than 30 minutes since the first hint → `ignored`
  - `pollDeposits(deps, chain)`. It reads the cursor from `chain_cursors`, calls `transfersTo(all known addresses, cursor + 1)`, enqueues a `deposit.hint` per transfer with key `{chain}:{txHash}`, and advances the cursor to `scannedTo − REQUIRED_CONFIRMATIONS`.
  - `getReceipt(deps, serial)` returns the public fields only: `{ serial, amount, payerName, recipient: { username, displayName }, createdAt }`.
  - `listActivity(deps, userId, after?: Date)`.

- [ ] **Step 1: Write the failing tests.**
  - `serial matches STL-XXXX-NNNN using Crockford alphabet` (1,000 samples).
  - `credits once under concurrent duplicate hints` (10 parallel `handleDepositHint` calls for the same transaction leave the balance at the amount, with 1 receipt and 1 notify).
  - `waits for confirmations` (11 confirmations → `pending` with no posting; 12 → credited).
  - `drops vanished unconfirmed transfer` (emit, then vanish → never credited).
  - `does not credit unsupported token`.
  - `matches mixed-case recipient`.
  - `attaches the matching intent's payer name to the receipt`.
  - `deposit with no intent still credits, receipt has null payer`.
  - `poll then hint for same tx credits once`.
  - `receipt exposes no internal ids or bank details` (assert the key set exactly).
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Concurrency rests on the ledger idempotency key and on `deposits` being unique on (chain, tx_hash, log_index). Insert `deposits` first with `ON CONFLICT DO NOTHING`; if no row comes back, return `credited` without posting.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(deposits): confirmed on-chain credits and receipts`.

---

### Task 13: API app

**Files:**
- Create:
  - `apps/api/src/{main,compose}.ts`
  - `middleware/{session,errors,rawBody}.ts`
  - `routes/{auth,signup,me,banks,links,public,receipts,activity,hooks,testing}.ts`
- Create: `packages/contracts/src/api.ts` (zod request and response schemas for every route)
- Create: `packages/config/src/env.ts`
- Test: `apps/api/src/routes/*.test.ts`, using `app.request()` against `useTestDb` and fakes.

**Interfaces:**
- Consumes: every application use case above.
- Produces these HTTP routes, all under `/v1`. JSON errors are `{ error: { code: ErrorCode; message } }`.

| Method and path | Auth | Body or query → response |
|---|---|---|
| `POST /auth/code` | none | `{ contact }` → `{ sent: true }` |
| `POST /auth/verify` | none | `{ contact, code }` → sets cookie, `{ kind: "session" }`, or `{ kind: "signup", ticket }` |
| `POST /auth/signout` | session | revokes, clears cookie |
| `POST /signup` | none | `{ ticket, username, bankCode, accountNumber }` → sets cookie, `{ kind: "session" }` (mobile: plus `token`). Never a user id. |
| `GET /username/:u/available` | none | `{ available: boolean }` |
| `GET /banks` | none | `{ banks }` |
| `POST /banks/resolve` | none, rate-limited 10/min/IP | `{ bankCode, accountNumber }` → `{ accountName }` |
| `GET /me` | session | `{ username, displayName, tier, walletStatus, balance: string }` (micro-units as a decimal string) |
| `GET /activity?after=` | session | items |
| `POST /links`, `GET /links`, `POST /links/:id/close` | session | link CRUD |
| `GET /public/:username` | none | public profile and default link |
| `POST /public/:username/intents` | none, rate-limited 20/hour/IP | intent with addresses |
| `GET /receipts/:serial` | none | receipt |
| `POST /hooks/onswitch` | signature | 200 always once verified; 401 if not |
| `POST /hooks/chain` | shared secret header `x-settle-hook` | `{ chain, txHash }` |
| `POST /_test/chain/emit`, `POST /_test/chain/confirm` | none | registered **only** when `PROVIDERS=fake` and `NODE_ENV !== "production"` |

- `env.ts`: `loadEnv(source = process.env)` parses with zod and fails fast. When `NODE_ENV === "production"`, it refuses `PROVIDERS=fake` and any `ONSWITCH_API_KEY` starting with `sandbox_`.
- `compose.ts` is the only file that imports `@settle/adapter-onswitch` or `@settle/adapter-evm`. It wires fakes when `PROVIDERS=fake`.

- [ ] **Step 1: Write the failing tests.**
  - `GET /me without session is 401`.
  - `forged cookie value is 401`.
  - `body userId is ignored`: `POST /links` with `{ userId: other }` creates the link for the session user.
  - `public profile has exactly the allowed keys`.
  - `webhook with bad signature is 401 and stores nothing`.
  - `webhook with good signature enqueues deposit.hint`.
  - `test routes absent when PROVIDERS=real`.
  - `loadEnv refuses fake providers in production`.
  - `loadEnv refuses sandbox key in production`.
  - `cookie flags are HttpOnly, Secure, SameSite=Lax`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. `rawBody` middleware keeps the exact bytes for `/hooks/*` before any JSON parsing. Every inbound webhook is stored in `inbound_webhooks(id, source, raw bytea, signature, body_sha256 unique, received_at)`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(api): authenticated v1 api and verified webhooks`.

---

### Task 14: Worker app

**Files:**
- Create: `apps/worker/src/{main,compose}.ts`, `handlers/{depositHint,walletProvision,notifyPaymentReceived}.ts`, `loops/{outbox,chainPoll}.ts`
- Test: `apps/worker/src/*.test.ts`

**Interfaces:**
- Consumes:
  - `claimBatch`, `complete`, `fail` (Task 5)
  - `handleDepositHint`, `pollDeposits` (Task 12)
  - `provisionWallet` (Task 10)
  - `Notifier`
- Produces:
  - `runOutboxOnce(deps): Promise<number>`, which returns the count handled. Topic routing:
    - `deposit.hint` → `handleDepositHint`; `unknown` → `fail`
    - `wallet.provision` → `provisionWallet`; `retry` → `fail`, max attempts 10
    - `notify.payment_received` → `Notifier` (`sms` or `email` to the user's contact, with data `{ amount, payer }`)
  - `runChainPollOnce(deps, chain)`
  - `main` loops the outbox every 1 s and polls the chain every 15 s, with graceful shutdown on SIGTERM.

- [ ] **Step 1: Write the failing tests.**
  - `routes each topic to its handler`.
  - `unknown topic is dead-lettered, not dropped`.
  - `pending deposit is retried later, not marked done`.
  - `poll + outbox credits a FakeChain transfer end to end`.
  - `SIGTERM finishes the in-flight batch then exits`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(worker): outbox consumer and chain polling`.

---

### Task 15: UI package (tokens, Mark, roll, primitives)

**Files:**
- Create: `packages/ui/src/{tokens.css,mark.ts,roll.ts}`, `components/{Amount,Mark,Coin,Button,Field,Screen,ThemeToggle}.tsx`
- Test: `packages/ui/src/mark.test.ts`, `roll.test.ts`

**Interfaces:**
- Produces:
  - `markPaths(seed: string, size: number): string[]`. Port it **verbatim in behaviour** from `docs/v2/design/settle-app.html` lines 2400–2440 (`rng`, `pick`, `curve`, `polar`, `markPaths`), typed.
  - `rollDigits(from: string, to: string): Array<{ char: string; changed: boolean }>`, the odometer diff used by `<Amount>`.
  - Components:
    - `<Amount value={Usd} size="hero" | "row" />`: thin 200-weight numerals with tabular figures, rolling on change, and honouring `prefers-reduced-motion`
    - `<Mark seed size framed? />`
    - `<Coin seed />`, for Stage moments only
    - `<Button variant="primary" | "quiet">`
    - `<Field>`
    - `<Screen>`
    - `<ThemeToggle>`
  - `tokens.css` copies the `:root` and dark tokens exactly from the prototype, including the Paper grain overlay and the curves `--ease-settle: cubic-bezier(.22,1.28,.36,1)` and `--ease-quiet: cubic-bezier(.2,0,0,1)`.

- [ ] **Step 1: Write the failing tests.**
  - `markPaths matches the prototype for known seeds`: extract the prototype functions into a test fixture by evaluating the HTML's script section in a VM, and compare outputs for `"settle"`, `"ada"`, `"STL-4Q7K-2291"` at sizes 24, 64, 200.
  - `seed is case- and whitespace-insensitive`.
  - `rollDigits marks only changed positions`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(ui): design tokens, the Mark, odometer`.

---

### Task 16: Web: welcome, sign-in and sign-up

**Files:**
- Create:
  - `apps/web/app/layout.tsx` (Geist via `next/font/google`, theme from the cookie or system preference)
  - `app/page.tsx` (welcome, with the drawn `<Coin>`)
  - `app/signin/page.tsx`, `app/signup/{page.tsx,bank/page.tsx,username/page.tsx}`
  - `lib/api.ts`
  - `next.config.ts` (rewrites `/api/v1/:path*` → `${API_ORIGIN}/v1/:path*`)
- Test: `apps/web/e2e/auth.spec.ts`

**Interfaces:**
- Consumes: the API routes (Task 13) and UI components (Task 15).
- Produces: `api<T>(path, init)`, a client fetch to `/api/v1` with `credentials: "include"` that throws `ApiError { code: ErrorCode }`.
- Screens match the prototype's `welcome`, `signin` and `signup` screens in `docs/v2/design/settle-app.html` for layout, copy and motion.
- The username step draws the Mark live as the user types.

- [ ] **Step 1: Write the failing Playwright tests** (fakes; contact `ada@example.com`; code read from `FakeNotifier` via `GET /v1/_test/last-code?contact=`, added to Task 13's test routes):
  - `new user signs up with bank and username and lands on home`.
  - `existing user signs in with a code`.
  - `taken username shows "That username is taken"`.
  - `wrong code shows the error and keeps the form`.
- [ ] **Step 2:** Run `pnpm --filter @settle/web e2e`. Expected: FAIL.
- [ ] **Step 3:** Implement the screens.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(web): welcome, sign-in, sign-up`.

---

### Task 17: Web: home, links and the money-arrives moment

**Files:**
- Create: `apps/web/app/(app)/home/page.tsx`, `(app)/links/{page.tsx,new/page.tsx}`, `components/Arrive.tsx`, `lib/useActivity.ts`
- Test: `apps/web/e2e/home.spec.ts`

**Interfaces:**
- `useActivity()` polls `GET /v1/activity?after=` every 3 seconds while the tab is visible.
- A new credited item triggers `<Arrive>`, the prototype `arrive` screen: the Coin turns to reveal the payment's Mark, and the amount rolls.
- Home shows the balance (`<Amount size="hero">`), activity rows, and "Share your link" (`settleme.cash/<username>`, copy and native share).
- Links lets the user create a link with an amount, note and expiry.

- [ ] **Step 1: Write the failing tests.**
  - `balance shows $0.00 for a new user`.
  - `test-emitted 400 USDC + confirm shows the arrive moment and $400.00`.
  - `creating a $400 link shows settleme.cash/ada/<slug>`.
  - `reduced motion skips the roll and shows the final amount`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(web): home, links, money arrives`.

---

### Task 18: Web: public pay page and receipt

**Files:**
- Create:
  - `apps/web/app/[username]/{page.tsx,[slug]/page.tsx}`
  - `app/r/[serial]/page.tsx`
  - `app/[username]/opengraph-image.tsx` (a link-preview card with the Mark and display name)
- Test: `apps/web/e2e/pay.spec.ts`

**Interfaces:**
- The pay page renders on the server (fast on 3G).
- It shows the display name, the "Verified bank" line, member since, and the Mark.
- The payer enters their name, the amount (prefilled from the link) and an optional note → `POST /public/:u/intents`.
- Then a "Paying from a crypto wallet?" disclosure reveals the network ("Base"), the asset ("USDC"), the address with a copy button, and a QR code (`qrcode` package, rendered as SVG). This is the only place crypto words appear.
- The page waits on the intent and shows "Received" with a link to the receipt once credited (`GET /public/intents/:id`, add to Task 13).
- The receipt page `/r/[serial]` shows the amount, payer as stated, recipient, date, and the serial's Mark, plus "Check a receipt" text.

- [ ] **Step 1: Write the failing tests.**
  - `stranger sees name, mark and no bank number or email`.
  - `payer flow: intent → emit matching transfer → "Received" → receipt shows "Hans Becker" and STL serial`.
  - `unknown username is a 404 page with calm copy`.
  - `no crypto words appear before the disclosure is opened`: assert the page text excludes `USDC|chain|wallet|gas|hash|blockchain|token` until the click.
  - `receipt page for a bad serial is 404`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat(web): public pay page and receipt`.

---

### Task 19: End-to-end slice, ADRs and local setup

**Files:**
- Create: `apps/web/e2e/slice.spec.ts`, `docs/adr/0001…0007-*.md` (titles from spec §13), `README.md`, `scripts/dev.sh`
- Modify: `.github/workflows/ci.yml` to start api, worker and web with `PROVIDERS=fake` and run Playwright

**Interfaces:**
- `pnpm dev` starts Postgres, runs migrations, and starts api (4000), worker and web (3000) with fakes.

- [ ] **Step 1: Write the failing test.** `slice.spec.ts` covers:
  1. Ada signs up.
  2. She creates a $400 "Logo" link.
  3. In a second browser context, Hans opens it, enters "Hans Becker", and the test emits and confirms a 400 USDC transfer to Ada's address.
  4. Ada's home shows the arrive moment and `$400.00`.
  5. Both Hans's "Received" view and Ada's activity link to the same `/r/STL-…` receipt with the same Mark SVG path.
  6. Replaying the same transfer hint leaves the balance at `$400.00`.
- [ ] **Step 2:** Run `pnpm e2e`. Expected: FAIL until wiring is complete; fix wiring only, with no new features.
- [ ] **Step 3:** Write the 7 ADRs (context, decision, consequences; at most one page each), and a README with prerequisites, `pnpm dev`, test commands, the env table and the dependency rule.
- [ ] **Step 4:** Run `pnpm turbo build typecheck lint test && pnpm depcruise && pnpm e2e`. Expected: all PASS.
- [ ] **Step 5:** Commit with the message `test: end-to-end first slice; docs: ADRs and setup`.

---

## Spec coverage (Phase 1)

| Spec section | Task |
|---|---|
| §5.1 repository and dependency rule | 1 |
| §5.2 ports, manifest, adapter rules | 6, 7, 8 |
| §6 ledger | 3, 4 |
| §7.1 getting paid; §15.3 deposits via ChainObserver; §15.6 intents | 11, 12 |
| §8 outbox, webhooks, timeouts | 5, 8, 13, 14 |
| §9 sessions, codes, public projection, key escrow port | 9, 10, 13 |
| §11 first slice; §12 validation; §13 ADRs | 16–19 |
| §15.1 environments (fakes, no sandbox keys) | 6, 13 |

Deferred to later phases per the roadmap:
- §7.2–7.5
- §10 (config tables)
- recovery, step-up and admin auth from §9
- §15.2, §15.4 conversion account, §15.5, §15.7
