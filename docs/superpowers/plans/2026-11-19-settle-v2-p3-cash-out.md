# Settle V2 Phase 3: Cash-out Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A signed-in user cashes out dollars to their verified Nigerian bank account at a rate and fee shown and held before they confirm with a code. If anything fails, the money comes back to their balance, and no retry can ever move money twice.

**Architecture:** Same modular monolith (ports and adapters, double-entry ledger, Postgres outbox). New pieces:
- versioned config in the database (fees, limits, risk settings, flags)
- an `OfframpProvider` port and `WalletProvider.transfer`, with OnSwitch adapters and fakes
- step-up codes for signed-in users
- a pure payout state machine in `domain`
- payout use cases in `application`, and payout jobs and a poll loop in the worker
- the web cash-out flow

Every payout transition is one database transaction: state change, postings and outbox messages together (spec §7).

**Tech Stack:** As Phase 2. New: `fast-check` (dev dependency of `@settle/domain`) for the property tests §12 asks for. Nothing else.

**Spec:** [docs/superpowers/specs/2026-11-16-settle-v2-build-design.md](../specs/2026-11-16-settle-v2-build-design.md): §5.2, §6, §7.2, §8, §9 (step-up, recovery hold), §10, §12, §15.4, §15.5, §15.8. Also read:
- [roadmap row 3](2026-11-16-settle-v2-roadmap.md)
- [docs/v2/onswitch-capabilities.md](../../v2/onswitch-capabilities.md) §2.2 (offramp), §2.5 (transfers), §2.8 (quotes), §2.9 (developer fee), §2.11 (status)
- the cash-out screens in [docs/v2/design/settle-app.html](../../v2/design/settle-app.html) and the cash-out messages in [docs/v2/design/settle-comms.html](../../v2/design/settle-comms.html)
- ADRs 0004 (Unknown outcomes), 0005 (sessions and step-up), 0007 (config in the database)

**Branching:** cut `p3-cash-out` from `p2-production-footing` (PR #3 is not merged yet). Once #3 merges, rebase onto `staging`. The PR targets `staging`.

## Decisions made for this phase (controller calls; the founder can overturn them)

| # | Decision | Why | Cost if wrong |
|---|---|---|---|
| D1 | **Config lives in one insert-only table, `config_versions(kind, version, value jsonb, effective_from, actor, reason, created_at)`.**<br>• `kind` is one of `fee_schedule`, `limit_tiers`, `risk_settings` or `feature_flags`.<br>• `value` is validated by a zod shape per kind in `contracts`.<br>• The effective value is the highest version with `effective_from <= now`.<br>• The table is its own audit log.<br>• Phase 3 writes versions with an owner-run CLI (`config:set`). The admin console arrives in Phase 6. | Meets §10 and ADR 0007 (versioned, effective-dated, audited) with one repo instead of four. | Splitting into the four tables §10 names is a mechanical migration. |
| D2 | **Seeded version 1 values:**<br>• fee `cashoutFeeBps: 80` (0.8%, the prototype's sample)<br>• Tier 1/2/3 daily and per-transaction limits: $200/$200, $2,000/$2,000, $10,000/$10,000<br>• risk: `driftToleranceBps: 50`, `quoteTtlSeconds: 60`, `depositGraceSeconds: 1800`, `fundingStaleSeconds: 120`, `slowNoticeSeconds: 120`, `minCashoutUsd: "1.00"`<br>• flags: `payoutsPaused: false`, `offrampFromAccount: false` | §7.2 defaults; Tier 1 and 2 match the prototype ("$50.00 used of $200.00", "up to $2,000 a day"). The quote countdown is 60 seconds, as the confirm screen shows ("This rate is held for you 0:60"), not the 5 minutes in §7.2. A shorter hold means fewer drift cancellations. | The founder sets the real fee and Tier 3 before launch with `config:set`. No code change. |
| D3 | **Fee mechanics.** Settle's fee is a percentage of the dollars cashed out. It is passed to the provider as `developer_fee` (bps / 100 %) and paid on-chain to `developer_recipient`.<br>• The user's balance goes down by the full amount ("You sent $50.00").<br>• The screen shows the fee in naira, "taken from the naira you received" (comms copy).<br>• **Display arithmetic always adds up:** `you get` = the provider's quoted naira out. `fee ₦` = `feeUsd × effective rate`. The rate shown is the **effective rate** = `ngnNet / (amount − fee)`, rounded to kobo.<br>• `developer_recipient` is env `OFFRAMP_FEE_RECIPIENT`, not DB config. | Matches the prototype's math ($50 → ₦70,837.00 − ₦566.70 = ₦70,270.30). Keeping the fee address out of the admin-editable database closes a fee-redirect path. | A display formula. |
| D4 | **Funding:** `deposit_address` then `WalletProvider.transfer` is the launch default (§15.5). `from_account` (OnSwitch's `wallet` field on initiate) is built now behind flag `offrampFromAccount`, off by default. | §15.5. | — |
| D5 | **The transfer is never retried, and its outcome is fixed in the database before the call.** The `payout.fund` job moves the payout to `funding` and **commits** before calling `transfer` (`maxAttempts: 1`). If a payout stays in `funding` longer than `fundingStaleSeconds` (a crash mid-call), it becomes `funding_unknown`. | ADR 0004. A crash can never lead to a second transfer. | — |
| D6 | **`funding_unknown` is resolved from two independent sources:**<br>1. **Offramp status.** Anything past `awaiting_deposit` means funded.<br>2. **`ChainObserver`:** a confirmed transfer to the deposit address, scanned from a block captured just before the transfer call.<br><br>If the status is still `awaiting_deposit` after `deposit.expiresAt + depositGraceSeconds` **and** the chain shows no transfer to the address, nothing was sent. The reserve is released and the payout is `failed`. | §7.2 step 5 says "offramp status and wallet webhook history". The chain replaces webhook history because it is independent of the provider (§15.3) and needs no paid plan. | One chain scan per unresolved payout. |
| D7 | **A failure after funding goes through `returning`.** The provider sends the deposit back to `refund_address`, which we always set to the user's own Base address.<br>• When the failure is observed, post `payout:{id}:sent`: Dr `user:reserved` / Cr holder (the money left).<br>• The refund arrives as an ordinary on-chain deposit. `recordDeposit` credits `available` as usual, links the deposit to the oldest `returning` payout of that user, marks it `returned`, and sends "back in your balance" instead of "you got paid".<br>• If less comes back than went out, the payout becomes `needs_review`. | §7.2 step 9: the reserve is released only once the money is observed back. The deposit observation is that proof, and money can't be credited twice. | That the refund goes to `refund_address` must be confirmed with OnSwitch (it is on the waiting list). A mislabelled match changes only a label. |
| D8 | **Completion posting** (`payout:{id}:complete`):<br>• Dr `user:{id}:reserved` amount<br>• Cr `holder:{p}:{acct}:USDC` amount<br>• Dr `settle:fee_wallet` fee<br>• Cr `settle:fees` fee<br><br>The fee is the provider's reported `developer_fee.amount_usd`, or the quoted fee if the provider reports none. The funding transfer's network fee posts as `payout:{id}:network_fee` (Dr `settle:network_costs` / Cr holder), from the transfer response's `fee`. **Settle absorbs it on cash-outs.** | §7.2 step 7 and §15.8. The fee wallet is ours and on-chain, so it is debit-normal (new kind `settle_fee_wallet`). | Phase 6 reconciliation compares `settle:fee_wallet` with the chain. |
| D9 | **The holder side of every payout posting is the USDC holder.** Moving between assets inside the provider is a Phase 6 reconciliation concern (`settle:asset_conversion`, §15.4). | The offramp is initiated with `base:usdc`. | A per-asset holder can show a temporary negative; reconciliation explains it. |
| D10 | **Step-up for cash-out is a fresh code sent to the user's account contact** (`contactOf(userId)`), bound to `(userId, purpose, subjectId = quoteId)`. A code works once, for that quote only. Passkeys are a later adapter. | §9. Binding to the quote means a code can't approve a different amount. | — |
| D11 | **Recovery hold:** add `users.money_out_locked_until` now, and check it at confirm. Phase 5 sets it. | §7.2 step 2. Cheap now. | — |
| D12 | **Screening of the cash-out person is deferred to Phase 5** (no `ScreeningProvider` yet). Cash-outs only go to the user's own bank account, which is name-verified at sign-up. | The provider isn't chosen. | Phase 5 inserts one check into confirm before launch. |
| D13 | **Limits:** cash-outs and sends count together. Usage is the sum of payouts not in `failed` or `returned`, created on the current **Africa/Lagos calendar day** (UTC+1, no DST). The per-user mutex is `SELECT … FOR UPDATE` on the `users` row inside the confirm transaction, which also guards the balance check. | The prototype says "Left to cash out or send today". The ledger has no non-negative guard, so the check needs the lock. | A rolling 24 hours instead is one query. |
| D14 | **Purpose on the bank transfer:** the port takes `purpose: "own_account"`, and the OnSwitch adapter maps it to `reason: "PERSONAL_TRANSFER"`. `sender_name` is the user's verified name, and `narration` is the payout's serial ("The receipt number is also the narration on the bank transfer", comms). | The user is moving their own money. | One mapping in the adapter. |
| D15 | **Kill switch `payoutsPaused`:** new quotes and confirms are refused with `PAYOUTS_PAUSED`, and queued `payout.initiate` jobs defer. Payouts already funded keep being tracked to the end. | §8. | — |
| D16 | **Payout heartbeat, poll staleness and readiness.** The payout poll loop's heartbeat (`payouts`) appears only in the worker's own health, never in api `/readyz` (Task 1 removes `poll` there too). | A provider or RPC outage must not stop the site from starting (Phase 2 re-review). | — |

## Global Constraints

- The dependency rule (`contracts ← domain ← application ← {persistence, adapters/*} ← apps/*`) stays enforced by dependency-cruiser.
- A provider name may appear only in its adapter package, in env key names, in its webhook route path, and in the composition roots (`tools/providerNames.test.ts`).
- Every adapter call returns `Outcome` (`ok`, `rejected`, `unknown`) with a 10 s deadline. Provider message text never crosses the port.
- **ADR 0004:** a call that may have moved money and returns `unknown` is never retried blindly. Offramp initiate **is** retry-safe because `reference` is our payout id; a duplicate-reference rejection is recovered by reading the status. `WalletProvider.transfer` is **not** retry-safe.
- Amounts cross ports and live in the database as integer minor units: USD micro-units (`Usd`, bigint) and NGN kobo (`Ngn`, bigint). Rates are decimal strings and are never stored as floats.
- Every ledger entry goes through `LedgerRepo.post` with an idempotency key from its cause: `payout:{id}:reserve|release|sent|complete|network_fee`.
- No user id is ever accepted from a request body. Routes take it from `requireSession`.
- No secret is ever logged, echoed, put in a URL or committed. That includes codes, account numbers and API keys. Logs carry `last4` only.
- No test or tool calls a live provider. OnSwitch contract tests replay documented or recorded shapes. A sandbox OnSwitch key is refused in every environment.
- Copy comes from the design files. Fees, limits and timings are shown as today's value and who set it. Never "always", "free" or "sorry".
- Use test-driven development: a failing test before code, for every task.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Two tabs or a double tap confirm at the same time, on one quote or two.** Exactly one payout per quote. The balance and the daily limit are never exceeded (Task 9, test `two concurrent confirms cannot overspend`).
2. **The worker dies after `funding` commits but before `transfer` returns.** The payout is never funded twice. It becomes `funding_unknown` and resolves from status and chain (Task 10, test `a stale funding payout is never re-funded`).
3. **The transfer timed out, but the money did reach the deposit address.** It must resolve to funded, never to `failed` with a released reserve, which would double the money once the late refund lands (Task 10, test `funding_unknown with a chain transfer resolves to funded`).
4. **Provider statuses arrive out of order, twice, or unknown** (`SCHEDULED`, `BLOCKED`, a new string). The final ledger is the same whatever the order, and an unknown status is never terminal (Task 4 property test, Task 6 mapping test).
5. **The quote expires on the code screen, or the fee changes between quote and confirm.** Confirm either uses the quote's locked values or returns `QUOTE_EXPIRED`. It never applies a different fee silently (Task 9, test `a fee change after the quote keeps the quoted fee`).

---

### Task 1: Phase 2 carry-overs

**Files:**
- Modify:
  - `apps/api/src/routes/health.ts` (+ test)
  - `apps/worker/src/health.ts` (+ test)
  - `docs/runbooks/escrow-exit.md`
  - `deploy/caddy/compose.yml`
  - `apps/worker/src/worker.test.ts`
  - `.github/workflows/ci.yml` (+ the existing workflow-pin test in `tools/deploy.test.ts`)
  - `packages/observability/src/sentry.ts` (+ test)
  - `apps/api/src/middleware/errors.ts` (+ test)
  - `docs/runbooks/server.md`
  - `docs/superpowers/plans/2026-11-16-settle-v2-roadmap.md`

- [ ] **Step 1: Write failing tests:**
  - `readyz ignores a stale poll heartbeat`: only `outbox` is in `REQUIRED`.
  - `worker healthz reports poll stale`: the worker health server returns 503 with `{stale:["poll"]}` when the poll heartbeat is older than 120 s.
  - `scrubs query strings from breadcrumbs and transactions`: register `beforeBreadcrumb`, which strips `?…`/`#…` from `data.url`, `data.to`, `data.from` and the `message` URLs. Register `beforeSendTransaction`, which runs the same scrub as `beforeSend`, including `request.url` and `query_string`.
  - `NOTIFY_REJECTED maps to 502`: it is in the `STATUS` map and `SCRUBBED`.
  - `ci.yml pins every action to a full SHA`: extend the existing pin test to `ci.yml`. Use the SHAs `deploy.yml` already uses. For any action `deploy.yml` doesn't use, resolve the tag's commit with `gh api repos/{owner}/{repo}/git/ref/tags/{tag}` (read-only) and keep a `# vX.Y.Z` comment.
- [ ] **Step 2:** In `worker.test.ts` "finishes the in-flight message, then stops claiming", make the "never claimed" assertion meaningful without a sleep. After `stop()` resolves, enqueue a message, run one more claim attempt through the runner's claim function and assert nothing was claimed. Or assert directly that the loop's claim counter didn't move after `stop()` resolved. No wall-clock waits.
- [ ] **Step 3: Docs:**
  - `escrow-exit.md` §3: replace the "expires tomorrow even if the drop below is missed" sentence with `VALID UNTIL does not apply under the container's trust authentication. The DROP ROLE below is mandatory; check \du afterwards.`
  - `deploy/caddy/compose.yml:4`: change the local note to `docker network create settle-production` only, because `compose.local.yml` owns `settle-staging` locally.
  - `server.md`: add a line saying that a box bootstrapped before Phase 2's final fix must re-run `deploy/bootstrap.sh` so the `settle-production` network exists.
  - Roadmap row 2: replace "KMS-backed `KeyVault` escrow" with "envelope escrow under an offline key". Replace "deploy (web on Vercel, api and worker on a Node host, managed Postgres)" with "one self-managed server (Docker Compose, Caddy, Postgres with WAL-G backups)".
- [ ] **Step 4:** Implement until green. Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 5:** Commit `chore: phase 2 carry-overs (readiness, sentry scrub, ci pins, runbook fixes)`.

### Task 2: Versioned config in the database

**Files:**
- Create:
  - `packages/contracts/src/config.ts`
  - `packages/persistence/migrations/0014_config.sql`
  - `packages/persistence/src/repos/configRepo.ts` (+ test)
  - `packages/application/src/config/resolve.ts` (+ test)
  - `tools/config/` (`src/set-cli.ts`, `src/show-cli.ts`, tests)
- Modify:
  - `packages/ports/src/repos.ts`: `Repos.config`
  - `packages/persistence/src/schema/*`: mirror
  - root `package.json`: scripts `config:set` and `config:show`

**Interfaces:**
- Produces in contracts:
  - `ConfigKind = "fee_schedule" | "limit_tiers" | "risk_settings" | "feature_flags"`
  - `FeeSchedule = { cashoutFeeBps: number }` (integer 0–1000)
  - `LimitTiers = { tiers: Record<"1"|"2"|"3", { dailyUsd: string; perTxUsd: string }> }` (decimal USD strings, parsed with `parseUsd`)
  - `RiskSettings = { driftToleranceBps; quoteTtlSeconds; depositGraceSeconds; fundingStaleSeconds; slowNoticeSeconds: number; minCashoutUsd: string }`
  - `FeatureFlags = { payoutsPaused: boolean; offrampFromAccount: boolean }`
  - `CONFIG_SHAPES: Record<ConfigKind, ZodType>`, with unknown keys rejected (`.strict()`)
  - `Versioned<T> = { version: number; value: T }`
- Produces in ports: `ConfigRepo { effective<K>(kind: K, at: Date): Promise<Versioned<ConfigValue<K>>>; insert(kind, value, { effectiveFrom, actor, reason, now }): Promise<{ version }> }`. `effective` throws `ConfigMissingError` if no version is effective.
- Produces in application: `resolveConfig(uow, clock): Promise<{ fee: Versioned<FeeSchedule>; limits: Versioned<LimitTiers>; risk: Versioned<RiskSettings>; flags: Versioned<FeatureFlags> }>`
- Migration 0014:
  - table `config_versions` with PK `(kind, version)`, `CHECK (kind IN (…))` and `actor text NOT NULL`
  - `settle_app` gets SELECT only. Writes come from the owner CLI.
  - an append-only trigger, as in 0001
  - seeds version 1 of each kind with D2's values, `actor 'seed'`, `effective_from '1970-01-01'`

- [ ] **Step 1: Write failing tests:**
  - `effective picks the highest version already in effect` (a future-dated v3 is ignored until its time)
  - `rejects a value with an unknown key`
  - `seeded defaults resolve` (asserts D2's exact values)
  - `app role cannot insert or update config_versions`
  - CLI: `config:set fee_schedule fee.json --actor ada --reason "launch fee"` prints old → new and inserts v2. It refuses without `--actor` and `--reason`, and refuses invalid JSON shapes. `config:show` prints the effective versions.
- [ ] **Step 2:** Implement. The CLI connects with the owner `DATABASE_URL` and validates with `CONFIG_SHAPES` before inserting. It accepts `--effective-from <ISO>`, defaulting to now.
- [ ] **Step 3:** Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 4:** Commit `feat(config): versioned config in the database with an owner CLI`.

### Task 3: Ledger extensions for payouts

**Files:**
- Modify:
  - `packages/contracts/src/ledger.ts`
  - `packages/domain/src/ledger/accounts.ts`
  - `packages/domain/src/ledger/` (new `payoutEntries.ts`, + tests)
  - `packages/domain/package.json`: devDependency `fast-check`
- Create: `packages/persistence/migrations/0015_ledger_payout_kinds.sql`

**Interfaces:**
- `JournalKind` gains `"payout_reserve" | "payout_release" | "payout_sent" | "payout_complete" | "network_cost"`.
- `AccountKind` gains `"settle_fee_wallet"`.
  - `settleFeeWallet() = "settle:fee_wallet"`
  - `settleNetworkCosts() = "settle:network_costs"`
  - `normalSide` makes `settle_fee_wallet` debit-normal.
- Migration 0015 replaces the `ledger_accounts.kind` CHECK with one that includes `settle_fee_wallet`.
- Produces in domain (each returns a `JournalDraft`):
  - `payoutReserveEntry({ payoutId, userId, amount })`: Dr `userAvailable`, Cr `userReserved` (spec §7.2), key `payout:{id}:reserve`.
  - `payoutReleaseEntry(...)`: the reverse, key `payout:{id}:release`.
  - `payoutSentEntry({ payoutId, userId, holderKey, amount })`: Dr `userReserved`, Cr holder, key `payout:{id}:sent`.
  - `payoutCompleteEntry({ payoutId, userId, holderKey, amount, feeUsd })`: the four postings of D8, key `payout:{id}:complete`. With `feeUsd = 0n` the fee postings are omitted.
  - `networkCostEntry({ payoutId, holderKey, feeUsd })`: key `payout:{id}:network_fee`.
  - Every `cause` includes `payoutId`.
- Produces in domain money helpers:
  - `mulUsdRate(usd: Usd, rate: string): Ngn`: exact bigint math, half-up to kobo; rejects a non-decimal rate.
  - `feeFromBps(amount: Usd, bps: number): Usd`: floor to the micro-unit.
  - `effectiveRate(ngnNet: Ngn, netUsd: Usd): string`: two decimals, half-up.

- [ ] **Step 1: Write failing property tests** (fast-check, about 200 runs each):
  - `every payout entry balances`
  - `reserve then release returns both accounts to the start`
  - `reserve then complete leaves reserved at zero`
  - `the same cause posted twice is a no-op` (persistence-level, against `LedgerRepo.post` with `useTestDb`)
- [ ] **Step 2: Write example tests:**
  - `mulUsdRate(50_000000n, "1416.74") === 7_083_700n` (₦70,837.00 in kobo)
  - `feeFromBps(50_000000n, 80) === 400000n` ($0.40)
  - `effectiveRate(7_027_030n, 49_600000n) === "1416.74"` (₦70,270.30 for $49.60)
- [ ] **Step 3:** Implement. Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 4:** Commit `feat(ledger): payout entry kinds, fee wallet account and money helpers`.

### Task 4: Payout state machine (domain)

**Files:**
- Create: `packages/domain/src/payouts/machine.ts` (+ `machine.test.ts`, `machine.property.test.ts`)
- Modify: `packages/contracts/src/payouts.ts` (new): states and the provider status union

**Interfaces:**
- `PayoutState = "reserved" | "initiated" | "funding" | "funding_unknown" | "funded" | "processing" | "completed" | "failed" | "returning" | "returned" | "needs_review"`. The terminal states are `completed`, `failed`, `returned` and `needs_review`.
- `ProviderPayoutStatus = "awaiting_deposit" | "processing" | "scheduled" | "completed" | "failed" | "reversed" | "blocked"`
- `PayoutEvent`, one of:
  - `{t:"initiated"; mode:"deposit_address"|"from_account"; driftOk: boolean}`
  - `{t:"funding_started"}`
  - `{t:"transfer"; result:"ok"|"rejected"|"unknown"}`
  - `{t:"funding_stale"}`
  - `{t:"status"; status: ProviderPayoutStatus; depositSeenOnChain?: boolean; windowClosed?: boolean}`
  - `{t:"refund_observed"; full: boolean}`
  - `{t:"paused"}` (no-op marker)
- `transition(state: PayoutState, e: PayoutEvent): { next: PayoutState; effects: PayoutEffect[] }` is pure. `PayoutEffect` is one of: `"post_release"`, `"post_sent"`, `"post_complete"`, `"enqueue_fund"`, `"notify_done"`, `"notify_returned"`, `"flag_review"`.
- **Transition table** (anything not listed returns `{next: state, effects: []}`, which makes duplicates and stale events no-ops):

  | From | Event | Next | Effects |
  |---|---|---|---|
  | reserved | initiated, driftOk false | failed | post_release, notify_returned |
  | reserved | initiated, deposit_address | initiated | enqueue_fund |
  | reserved | initiated, from_account | funded | — |
  | initiated | funding_started | funding | — |
  | funding | transfer ok | funded | — |
  | funding | transfer rejected | failed | post_release, notify_returned |
  | funding | transfer unknown / funding_stale | funding_unknown | — |
  | funding_unknown | status ∉ {awaiting_deposit} | funded, then re-apply the same status from funded | — |
  | funding_unknown | status awaiting_deposit, windowClosed, depositSeenOnChain false | failed | post_release, notify_returned |
  | funding_unknown | status awaiting_deposit, depositSeenOnChain true | funded | — |
  | funded / processing | status processing or scheduled | processing | — |
  | funded / processing | status completed | completed | post_complete, notify_done |
  | funded / processing | status failed, reversed or blocked | returning | post_sent |
  | returning | refund_observed full | returned | notify_returned |
  | returning | refund_observed not full | needs_review | flag_review |
  | completed | status reversed | needs_review | flag_review |

  A provider `failed` status while `initiated` (never funded, e.g. an expired deposit) goes to `failed` with `post_release` and `notify_returned`.

- [ ] **Step 1: Write failing example tests**, one per table row, named after the row. Include `funding_unknown with a chain transfer resolves to funded`.
- [ ] **Step 2: Write a failing property test,** `any order or duplication of the same provider history reaches the same terminal state and the same set of ledger effects`. Generate a valid history, then shuffle it and duplicate random events. Fold `transition` from `reserved`, collecting posting effects. Assert that `post_release`, `post_sent` and `post_complete` each appear at most once, and that release never appears together with sent or complete.
- [ ] **Step 3:** Implement. Run `pnpm --filter @settle/domain test`. Expected: pass.
- [ ] **Step 4:** Commit `feat(domain): payout state machine with order-independence property tests`.

### Task 5: Offramp and transfer ports, fakes and conformance suites

**Files:**
- Modify:
  - `packages/ports/src/providers.ts`
  - `packages/fakes/src/` (new `offramp.ts`; `wallet.ts` gains transfer)
  - `packages/fakes/src/conformance/` (new `offramp.ts`; wallet transfer cases)

**Interfaces:**
- `OfframpManifest = { provider: string; corridors: Array<{ country: "NG"; currency: "NGN"; minUsd: Usd; maxUsd: Usd }>; funding: Array<"deposit_address"|"from_account"> }`
- `OfframpProvider`:
  - `quote({ amount: Usd; country: "NG"; asset: "base:usdc"; feeBps: number }): Promise<Outcome<{ providerRate: string; ngnOut: Ngn; expiresAt: Date }>>`
  - `initiate({ payoutId: string; amount: Usd; asset: "base:usdc"; feeBps: number; feeRecipient: string; refundAddress: string; beneficiary: { bankCode: string; accountNumber: string; accountName: string }; senderName: string; narration: string; purpose: "own_account"; funding: { mode: "deposit_address" } | { mode: "from_account"; providerAccountId: string } }): Promise<Outcome<OfframpView>>`
  - `status(payoutId: string): Promise<Outcome<OfframpView>>`
- `OfframpView = { status: ProviderPayoutStatus; providerRate: string; ngnOut: Ngn; deposit: { address: string; amount: Usd; expiresAt: Date } | null; feeUsd: Usd | null; depositTxHash: string | null }`. An unrecognised provider status is `unknown`, never a view.
- `WalletProvider` gains:
  - `transfer({ providerAccountId; to: string; asset: "base:usdc"; amount: Usd }): Promise<Outcome<{ providerRef: string | null; txHash: string | null; feeUsd: Usd | null }>>`
  - manifest field `transferRetrySafe: false`
- Fakes:
  - `createFakeOfframp({ db? })` stores its state in `FakeStore`.
  - Quote rate `"1416.74"` with the fee applied. Initiate gives `awaiting_deposit` with a deterministic deposit address and `expiresAt = now + 30 min`. Initiating an existing payout id returns the same view (idempotent).
  - After the fake wallet transfers to that address, status goes to `processing`, then `completed` on the next `status` call.
  - Magic amounts:
    - cents `.66` → after funding, status `failed`, and the fake chain emits a refund deposit of the full amount to the refund address
    - `.77` → `transfer` returns `unknown` but **did** move the money
    - `.78` → `transfer` returns `unknown` and did **not** move it
    - `.88` → initiate's `ngnOut` is 1% below the quote (drift)
  - Hooks: `setStatus(payoutId, status)`, `views()`.
- Conformance:
  - `describeOfframpConformance(name, make, controls)`: quote returns positive kobo; initiate twice with the same payoutId gives one payment; status of an unknown id is `rejected`; an unknown provider status is `unknown`.
  - `describeWalletProviderConformance` gains `transfer returns a provider ref or unknown, never throws`.

- [ ] **Step 1:** Write the conformance suites and run them against the fakes. They fail first.
- [ ] **Step 2:** Implement the ports and fakes. Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 3:** Commit `feat(ports): OfframpProvider and WalletProvider.transfer with fakes and conformance suites`.

### Task 6: OnSwitch offramp and transfer adapters

**Files:**
- Create:
  - `packages/adapter-onswitch/src/offramp.ts` (+ test)
  - `packages/adapter-onswitch/src/transfer.ts` (+ test)
  - fixtures `offramp_quote.json`, `offramp_initiate.json`, `offramp_initiate_wallet.json`, `payment_status_{awaiting,processing,completed,failed,reversed,scheduled,blocked,weird}.json`, `offramp_duplicate_reference.json`, `wallet_transfer.json`
- Modify: `packages/adapter-onswitch/src/index.ts` (`createOnSwitch` returns `{ banks, wallet, offramp }`)

**Interfaces and mapping:**
- `quote` → `POST /offramp/quote` with body `{ amount, country:"NG", asset, currency:"NGN", channel:"BANK", developer_fee, developer_recipient }`. Amounts go out as decimal strings from `Usd`, and `developer_fee = bps/100`. Map: `rate` → `providerRate`, `destination.amount` → `ngnOut` (kobo), `expiry` → `expiresAt`.
- `initiate` → `POST /offramp/initiate`:
  - fields: `reference: payoutId`, `beneficiary { holder_type:"INDIVIDUAL", holder_name, account_number, bank_code }`, `sender_name`, `narration`, `reason:"PERSONAL_TRANSFER"`, `refund_address`, `callback_url` (the existing hooks URL), and `wallet` only for `from_account`
  - **Duplicate reference:** a 400 whose body says the reference already exists is recovered with `status(payoutId)` and returned as `ok`. Any other 4xx is `rejected`. Transport failure or 5xx is `unknown` (retry-safe by reference).
- `status` → `GET /payment/status?reference={payoutId}`. Status mapping:
  - `AWAITING_DEPOSIT` → `awaiting_deposit`
  - `PROCESSING` → `processing`
  - `SCHEDULED` → `scheduled`
  - `COMPLETED` or `SUCCESS` → `completed`
  - `FAILED` or `CANCELLED` → `failed`
  - `REVERSED` → `reversed`
  - `BLOCKED` → `blocked`
  - anything else → `unknown("unrecognised status")`
  - Read `developer_fee.amount_usd` into `feeUsd` and `meta.hash` into `depositTxHash`.
- `transfer` → `POST /wallet/transfer` with `{ wallet_id, asset, recipient, amount }`. Map `reference`, `transaction_hash` and `fee.amount` (USD). A transport failure, 5xx, 408 or 429 is `unknown`, and **the adapter never retries it**, even inside the HTTP helper. Add a `noRetry` flag to `Http.request` if the helper retries anything today.
- The fixtures follow the documented shapes in onswitch-capabilities §2.2/§2.5/§2.8, with field names verbatim, and each file says so in a `"_source"` key. Live verification is deferred to the OnSwitch staging account (it is on the founder's list).

- [ ] **Step 1: Write failing tests** against `fakeFetch`:
  - the exact request bodies (assert `reason`, `refund_address`, `reference` and `developer_fee: 0.8` for 80 bps)
  - each status fixture maps as listed, and `weird` gives `unknown`
  - duplicate reference recovers through status
  - a transfer timeout gives `unknown`, and `fetch` was called exactly once
  - the account number never appears in a log line (the logger spy sees `last4` only)
  - both conformance suites pass against the adapter with fixture-backed fetch
- [ ] **Step 2:** Implement. Run `pnpm --filter @settle/adapter-onswitch test`, then the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(onswitch): offramp quote, initiate and status, and wallet transfer`.

### Task 7: Step-up codes and the money-out lock

**Files:**
- Create:
  - `packages/persistence/migrations/0016_step_up.sql`
  - `packages/application/src/identity/stepUp.ts` (+ test)
  - `apps/api/src/routes/stepUp.ts` (+ test)
- Modify:
  - `packages/ports/src/repos.ts` (`IdentityRepo` step-up methods)
  - `packages/persistence/src/repos/identityRepo.ts`
  - `packages/contracts/src/notifications.ts`: template `step_up_code`, using the same subject, pre-text and SMS as `sign_in_code`
  - the `Notifier` template union
  - `packages/contracts/src/api.ts`, `apps/api/src/app.ts`

**Interfaces:**
- Migration 0016:
  - `step_up_codes(id uuid pk, user_id, purpose text CHECK (purpose IN ('cash_out')), subject_id text, code_hmac, expires_at, attempts int default 0, used_at, created_at)`
  - `users.money_out_locked_until timestamptz NULL`
  - grants: SELECT and INSERT, plus `UPDATE (attempts, used_at)`; DELETE goes in the retention purge alongside `sign_in_codes`
- Application:
  - `requestStepUp(deps, { userId, purpose, subjectId, ip }): Outcome<{ sent: true }>`:
    - the code goes to `contactOf(userId)`, with HMAC over `stepup:{userId}:{purpose}:{subjectId}`
    - TTL 10 min, 6 digits
    - rate bucket `stepup:user:{userId}`, 3 per 15 min
    - a failed send consumes the code and refunds the rate event, as sign-in does
  - `consumeStepUp(r: Repos, { userId, purpose, subjectId, code, now }): Promise<Outcome<void>>`:
    - it is called **inside** the caller's transaction and atomically marks the code used
    - a wrong code takes an attempt in its own transaction first (the existing `takeAttempt` pattern), using the same max-attempts constant as sign-in
    - errors: `CODE_INVALID` or `CODE_EXPIRED`
- API: `POST /v1/step-up/code` with body `{ purpose: "cash_out", subjectId }` → `{ sent: true }`. It needs `requireSession`, and for cookie auth the existing Origin check.

- [ ] **Step 1: Write failing tests:**
  - `a step-up code works once, for its subject only`: the right code with a different quote id gives `CODE_INVALID`
  - `expires after 10 minutes`
  - `the fourth request in 15 minutes is rate-limited`
  - `a failed send leaves no usable code`
  - `the code is sent to the account's own contact, never to a body-supplied address` (the body has no contact field, and an extra field is rejected)
  - the route needs a session (401 without one)
- [ ] **Step 2:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(identity): step-up codes bound to a purpose and subject; money-out lock column`.

### Task 8: Limits, cash-out options and quotes

**Files:**
- Create:
  - `packages/domain/src/limits.ts` (+ test)
  - `packages/application/src/payouts/quote.ts` (+ test)
  - `packages/application/src/payouts/options.ts` (+ test)
  - `packages/persistence/migrations/0017_payout_quotes.sql`
  - `packages/persistence/src/repos/payoutRepo.ts` (quotes part, + test)
  - `apps/api/src/routes/cashout.ts` (+ test)
- Modify:
  - `packages/ports/src/repos.ts` (`Repos.payouts`)
  - `packages/persistence/src/repos/accountRepo.ts`: add `bankAccountForPayout(userId, id): { id, bankCode, accountName, last4, accountNumber } | null` (opens the sealed number), and expose `id` and `last4` in a `listBankAccountsPublic(userId)` that never returns the number
  - `apps/api/src/types.ts` (`AppDeps.offramp`)
  - `packages/contracts/src/api.ts`, `packages/contracts/src/errors.ts`, `apps/api/src/middleware/errors.ts`

**Interfaces:**
- Domain:
  - `lagosDayStart(now: Date): Date`, which is midnight UTC+1
  - `checkLimits({ amount, tier, limits, usedToday, available, minUsd, corridorMaxUsd }): { ok: true } | { ok: false; code: "AMOUNT_TOO_SMALL"|"AMOUNT_TOO_LARGE"|"LIMIT_EXCEEDED"|"INSUFFICIENT_BALANCE"; remaining?: Usd }`
  - Order of checks: min, per-tx (`min(tier perTx, corridor max)`), daily, balance.
- Migration 0017 creates every payout table, so Task 9 needs no migration:
  - `payout_quotes(id uuid pk, user_id, bank_account_id, amount_usd numeric(38,0), fee_bps int, fee_usd numeric(38,0), provider_rate text, effective_rate text, ngn_gross_kobo, fee_ngn_kobo, ngn_net_kobo numeric(38,0), expires_at, provider_expires_at, fee_version int, risk_version int, limits_version int, created_at, used_at)`, with SELECT and INSERT plus `UPDATE (used_at)`
  - `payouts`, `payout_events` and `deposits.payout_id`, exactly as listed under Task 9
- `PayoutRepo.usedToday(userId, since: Date): Usd` is built here (it excludes `failed` and `returned`). The rest of `PayoutRepo` comes in Task 9.
- Application:
  - `cashoutOptions(deps, userId)` returns `{ bankAccounts: [{ id, bankName, last4, accountName }], tier, dailyUsd, usedTodayUsd, remainingUsd, minUsd, feeBps, paused, moneyOutLockedUntil }`. `bankName` comes from `BankDirectory.banks()`, and falls back to the bank code if that call fails.
  - `createQuote(deps, userId, { amountUsd, bankAccountId })`:
    - refuses with `PAYOUTS_PAUSED` or `MONEY_OUT_LOCKED`, runs `checkLimits` (usage from `PayoutRepo.usedToday`), then calls `offramp.quote`
    - computes D3's numbers and stores the quote with `expires_at = min(now + quoteTtlSeconds, providerExpiresAt)`
    - returns `{ id, amountUsd, feeUsd, feeBps, effectiveRate, ngnGross, feeNgn, ngnNet, expiresAt, bank: { name, last4 } }`
    - an `unknown` from the provider gives `PROVIDER_UNAVAILABLE`
- API (all under `requireSession`; POSTs rate-limited with a new `RATE.cashout` bucket of 20 per 10 min per user):
  - `GET /v1/cashout/options`
  - `POST /v1/cashout/quotes` with body `{ amountUsd: string, bankAccountId }`
- New error codes and HTTP statuses: `AMOUNT_TOO_SMALL` 422, `AMOUNT_TOO_LARGE` 422, `LIMIT_EXCEEDED` 422 (`detail.remainingUsd`), `INSUFFICIENT_BALANCE` 422, `PAYOUTS_PAUSED` 503, `MONEY_OUT_LOCKED` 423 (`detail.unlockAt`), `QUOTE_EXPIRED` 409, `BANK_ACCOUNT_NOT_FOUND` 404, `WALLET_NOT_READY` 409.

- [ ] **Step 1: Write failing tests:**
  - `usage resets at 00:00 Africa/Lagos`: 22:59 UTC and 23:00 UTC fall on different days
  - each `checkLimits` code, in the stated order
  - `quote for $50 at 80 bps shows ₦70,837.00, fee ₦566.70, gets ₦70,270.30` (the fake rate)
  - `quote expires at the earlier of ttl and provider expiry`
  - `paused flag refuses quotes`
  - `another user's bank account is BANK_ACCOUNT_NOT_FOUND`
  - `options never contains an account number` (assert that no 10-digit run appears in the JSON)
- [ ] **Step 2:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(cashout): limits, options and locked quotes`.

### Task 9: Confirm a cash-out (reserve) and read payouts

**Files:**
- Create:
  - `packages/application/src/payouts/confirm.ts` (+ test)
  - `packages/application/src/payouts/read.ts` (+ test)
- Modify:
  - `packages/persistence/src/repos/payoutRepo.ts` (+ test)
  - `apps/api/src/routes/cashout.ts` (+ test)
  - `packages/application/src/activity/*`: payouts in the activity list

**Interfaces:**
- Tables (created by Task 8's migration 0017):
  - `payouts(id uuid pk, user_id, serial text unique, quote_id uuid unique references payout_quotes, bank_account_id, bank_label text, amount_usd, fee_usd, fee_bps, ngn_net_kobo, ngn_out_kobo, effective_rate, funding_mode text, state text CHECK (…the 11 states), state_version int default 0, provider_status text, deposit_address text, deposit_amount_usd, deposit_expires_at, funding_from_block numeric, transfer_ref text, transfer_tx_hash text, failure_reason text, fee_version, risk_version, limits_version, created_at, initiated_at, funded_at, completed_at, slow_notified_at, updated_at)`
  - `payout_events(id, payout_id, at, from_state, to_state, event jsonb)`, append-only by trigger
  - grants: SELECT and INSERT on both, plus column-level UPDATE on the mutable payout columns only
  - `deposits.payout_id uuid NULL`, with `UPDATE (payout_id)`
- Repo:
  - `PayoutRepo.insert(...)`
  - `get(id)`, `getForUser(userId, id)`, `getBySerial(userId, serial)`
  - `usedToday` (from Task 8)
  - `advance(id, fromVersion, patch, event): Promise<boolean>`: an optimistic update `WHERE id AND state_version = fromVersion` that also writes the `payout_events` row; `false` on a conflict
  - `listActive(states, limit)`
  - `oldestReturning(userId)`
- `confirmCashout(deps, userId, { quoteId, code })`, in **one** `uow.run`:
  1. `SELECT … FOR UPDATE` the user row (`users.tier`, `money_out_locked_until`).
  2. If a payout already exists for `quoteId`, return it (idempotent confirm).
  3. Load the quote and check that it belongs to the user, is unused and unexpired (`QUOTE_EXPIRED`). Read the flags (`PAYOUTS_PAUSED`) and the lock (`MONEY_OUT_LOCKED`). Check the wallet is `ready` (`WALLET_NOT_READY`).
  4. `consumeStepUp(purpose "cash_out", subjectId quoteId)`.
  5. `checkLimits` with the **quote's** `limits_version` values, today's usage and the available balance.
  6. Insert the payout: id `newId()`, serial `newSerial`, state `reserved`, every amount and version copied from the quote.
  7. Post `payoutReserveEntry`, after `ensureAccount(userReserved, "user_reserved")`.
  8. Mark the quote used.
  9. Enqueue `payout.initiate` with key `{payoutId}`.

  Return `{ payoutId, serial, state }`.
- `getPayout(deps, userId, idOrSerial)` returns `{ id, serial, state, amountUsd, feeUsd, effectiveRate, ngnNet, ngnOut, bank, createdAt, completedAt, seconds }`. Every internal state maps to a display status: `on_its_way`, `delayed` (not terminal and older than `slowNoticeSeconds`), `arrived`, `coming_back` (returning), `back_in_balance` (failed or returned), or `checking` (needs_review). The ledger, provider and deposit-address details are never returned.
- API:
  - `POST /v1/cashouts` with body `{ quoteId, code }` → 201 `{ payoutId, serial, state }`
  - `GET /v1/cashouts/:idOrSerial`
  - The activity list includes payouts as `Cash out to {bank} ···{last4}` with `−{amount}`.

- [ ] **Step 1: Write failing tests:**
  - `two concurrent confirms cannot overspend`: balance $60, two quotes of $50, confirmed in parallel through `Promise.all` on two connections. Exactly one succeeds; the other gets `INSUFFICIENT_BALANCE`. Available is $10 and reserved is $50.
  - `confirming the same quote twice returns one payout` (also run in parallel)
  - `a fee change after the quote keeps the quoted fee`: insert fee v2 at 200 bps between quote and confirm, and the payout's `fee_bps` is 80
  - `an expired quote is QUOTE_EXPIRED and reserves nothing`
  - `a wrong code reserves nothing and counts an attempt`
  - `money_out_locked_until in the future refuses with unlockAt`
  - `reserve, payout row and outbox message commit together` (force a failure after the insert; nothing persists)
  - `getPayout never exposes the deposit address or provider status`
- [ ] **Step 2:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(cashout): confirm with step-up, reserve under a per-user lock, payout reads`.

### Task 10: Worker: initiate, fund and resolve unknown funding

**Files:**
- Create:
  - `packages/application/src/payouts/initiate.ts`, `fund.ts`, `resolveFunding.ts`, `applyTransition.ts` (+ tests)
  - `apps/worker/src/handlers/payoutInitiate.ts`, `payoutFund.ts` (+ tests)
- Modify:
  - `apps/worker/src/loops/outbox.ts` (`ROUTES`)
  - `apps/worker/src/types.ts` (`WorkerDeps.offramp`, `feeRecipient`)

**Interfaces:**
- `applyTransition(r: Repos, payout, event, ctx)` runs `transition()`. It then executes the effects in the **same** transaction:
  - the posts are the Task 3 builders
  - `enqueue_fund` → `payout.fund` with key `{id}`
  - notifications → `notify.cashout` with key `{id}:{kind}`
  - `flag_review` → an error log and `ErrorReporter.capture` with the payout id only

  It then calls `advance(id, version, patch, event)`. On a version conflict it re-reads and returns `"conflict"`, and the handler defers 1 s.
- `initiatePayout(deps, payoutId)`:
  - if paused, defer 60 s
  - open the bank account, then call `offramp.initiate` with D14's fields and D6's refund address (the user's Base address)
  - the funding mode comes from the flag and the manifest
  - drift: `driftOk = ngnOut * 10000 >= ngnNet * (10000 - driftToleranceBps)`, using the payout's `risk_version` values
  - stores the deposit fields, then `applyTransition(initiated)`
  - `unknown` defers with backoff (retry-safe); `rejected` → `failed`, with `post_release` and `notify_returned`
  - job `payout.initiate`, maxAttempts 10; `onDead` → `needs_review`
- `fundPayout(deps, payoutId)`, job `payout.fund`, **maxAttempts 1**:
  1. In a transaction, `applyTransition(funding_started)`, storing `funding_from_block` from the chain observer's head. **Commit.**
  2. Call `wallet.transfer(deposit address, deposit amount)`.
  3. In a transaction, `applyTransition(transfer: result)`. On `ok`, also store `transfer_ref`/`transfer_tx_hash` and post `networkCostEntry` if `feeUsd` is present.
  - `onDead` (a crash or timeout of the handler itself) does **nothing to money**. The stale sweep below handles it.
- `resolveFunding(deps, payout)`, called by the poll loop in Task 11:
  - for `funding` older than `fundingStaleSeconds` → `funding_stale`
  - for `funding_unknown` → read `offramp.status`, and if it is `awaiting_deposit`, scan `ChainObserver.transfersTo([deposit address])` from `funding_from_block`
  - then `applyTransition(status, { depositSeenOnChain, windowClosed: now > deposit_expires_at + depositGraceSeconds })`

- [ ] **Step 1: Write failing tests** (worker harness, fakes, FixedClock):
  - `a stale funding payout is never re-funded`: the transfer hook throws after the money moved; advance 121 s; one poll gives `funding_unknown`; after resolution the fake wallet saw exactly **one** transfer
  - `funding_unknown with a chain transfer resolves to funded` (magic `.77`)
  - `funding_unknown with no transfer after the window releases the reserve` (magic `.78`; the balance is back and `notify.cashout returned` is enqueued)
  - `drift past tolerance cancels before funding` (magic `.88`; no transfer and the reserve is released)
  - `initiate retried after unknown creates one provider payment`
  - `paused defers initiate but not tracking`
  - `from_account mode skips the transfer` (flag on)
- [ ] **Step 2:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(worker): payout initiate, fund-once and unknown-funding resolution`.

### Task 11: Tracking, completion, returns and cash-out notifications

**Files:**
- Create:
  - `packages/application/src/payouts/track.ts` (+ test)
  - `apps/worker/src/loops/payoutPoll.ts` (+ test)
  - `apps/worker/src/handlers/payoutTrack.ts`, `notifyCashout.ts` (+ tests)
- Modify:
  - `packages/application/src/deposits/recordDeposit.ts` (+ test)
  - `packages/contracts/src/notifications.ts` and the `Notifier` template union
  - the hint routing for `payment_status` hints (where `ProviderHint` is enqueued)
  - `apps/worker/src/worker.ts`, `apps/worker/src/health.ts`

**Interfaces:**
- `trackPayout(deps, payoutId)` reads `offramp.status` and calls `applyTransition({t:"status", status})`. On completion it stores `ngn_out_kobo`, `completed_at` and the provider's `feeUsd`, which `post_complete` uses (falling back to the payout's `fee_usd`).
- Poll loop `payoutPollLoop`, every 5 s, batch ≤ 10:
  - tracks `initiated` (from_account), `funded`, `processing` and `returning` payouts. `returning` only flags review if nothing has come back after 48 h.
  - runs `resolveFunding` for `funding` and `funding_unknown`
  - sends the slow notice once: not terminal, no `slow_notified_at`, and older than `slowNoticeSeconds` → enqueue `notify.cashout slow`, set `slow_notified_at`
  - beats heartbeat `payouts` (worker health only, per D16)
- A `payment_status` hint whose reference is a payout id enqueues `payout.track` with key `{payoutId}:{inbound webhook id}`.
- `recordDeposit`: after the normal credit, if the deposit's user has a `returning` payout (`oldestReturning`), set `deposits.payout_id` and apply `refund_observed` with `full = depositAmount >= payout.amount_usd`. Enqueue `notify.cashout returned` **instead of** `notify.payment_received`. A deposit that matches no `returning` payout is handled exactly as today.
- Templates (`renderNotification`; email only, no SMS, because the comms rule is "SMS only for codes and security"; copy verbatim from settle-comms.html):

  | Template | Subject | Pre-text |
  |---|---|---|
  | `cashout_done` | `₦{ngnOut} is in your {bank} account` | `Arrived in {seconds} seconds at {bank} ···{last4}. You sent ${amount}.` |
  | `cashout_slow` | `Your cash-out is taking a little longer` | `₦{ngnNet} to {bank} ···{last4} is on its way. Your money is safe either way.` |
  | `cashout_returned` | `${amount} is back in your balance` | `Your cash-out to {bank} ···{last4} didn't go through. Nothing is lost.` |

  The bodies follow the comms rows: for done, the "You sent / Rate / Fee, {bps}% set by Settle / You got" rows; for returned, the lede "Nothing left your account and nothing is lost." and a "Try again" link to `/cash-out`.

- [ ] **Step 1: Write failing tests:**
  - `completed posts complete once and notifies done` (the poll runs three times after completion; there is one entry and one notification)
  - `failure after funding goes to returning, then returned when the refund deposit lands` (magic `.66`). Assert available is restored exactly once, the payment_received notification is **not** sent and `cashout_returned` is.
  - `a short refund flags review`
  - `SCHEDULED then COMPLETED completes`
  - `an unknown provider status changes nothing`
  - `slow notice is sent once after 120 seconds`
  - `a payment_status hint triggers tracking`
  - `worker health includes payouts; api readyz does not`
- [ ] **Step 2:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(worker): payout tracking, completion, returns and cash-out emails`.

### Task 12: Web cash-out flow

**Files:**
- Create:
  - `apps/web/app/(app)/cash-out/page.tsx`: amount, then review with countdown, then code
  - `apps/web/app/(app)/activity/[serial]/page.tsx`: the payout status and receipt
  - `apps/web/e2e/cashout.spec.ts`
- Modify:
  - `apps/web/app/(app)/home/page.tsx`: the Cash out action, and banners
  - `apps/web/lib/copy.ts`, `apps/web/lib/api.ts` (`LOCAL_COPY`)

**Screens and copy** (verbatim from settle-app.html):
1. **Amount.** "You cash out $X" and "{bank} ···{last4} gets" with "Left to cash out or send today: ${used} used of ${daily}".
2. **Review.** Rows `Rate $1 = ₦{effectiveRate}`, `Fee, {bps/100}% −₦{feeNgn}` and `Arrives Usually under a minute`, plus `This rate is held for you` with a countdown to `expiresAt`. At zero it re-quotes automatically and says `The rate changed. Here's the new one.` Button: `Confirm cash out`.
3. **Code.** `Confirm it's you`, a 6-digit field with `autocomplete="one-time-code"`. Requesting the step-up code happens on entering this screen.
4. **Status.** `On its way to {bank} ···{last4}` → `Arrived in {bank} ···{last4}, in {seconds} seconds`. The page polls `GET /v1/cashouts/:id` every 2 s for up to 5 min. Display status text:
   - `delayed` → `Waiting for the bank to confirm. If it can't go through, the ${amount} comes straight back to your balance.`
   - `coming_back` → `Your money is with our payout partner and coming back.`
   - `back_in_balance` → `Your cash out to {bank} ···{last4} didn't go through. ${amount} is back in your balance.` with a `Try again` button
- Error copy (`LOCAL_COPY`):
  - `PAYOUTS_PAUSED`: `Cash outs are paused right now. Your dollars are safe.`
  - `MONEY_OUT_LOCKED`: `Cash-outs and sends unlock at {time}.`
  - `LIMIT_EXCEEDED`: `That's more than you can cash out today. You have ${remaining} left.`
  - `INSUFFICIENT_BALANCE`: `That's more than your balance.`
  - `AMOUNT_TOO_SMALL`: `The smallest cash out is ${min}.`
  - `CODE_INVALID`: the existing copy
- Home banners: the paused banner `Cash outs are delayed. Your dollars are safe.` / `Getting paid works as normal.`; the money-out-locked banner from the prototype.

- [ ] **Step 1: Write failing Playwright tests** (on fakes, using the existing e2e harness and test routes to read the code):
  - `cash out $50 arrives`: the review shows `₦70,270.30`, then confirm with the code from `/v1/_test/last-code`, then `Arrived in`
  - `a failed cash-out comes back`: amount `$10.66` reaches `didn't go through` and the balance is restored
  - `over the daily limit shows the remaining amount`
  - `paused shows the banner and blocks confirm` (toggled through a new test route `POST /v1/_test/config/flags`, which exists only on the fake surface and is refused in production like the other test routes)
- [ ] **Step 2:** Implement. Run `pnpm --filter @settle/web e2e` on a quiet machine. Expected: pass.
- [ ] **Step 3:** Commit `feat(web): cash-out flow, payout status page and banners`.

### Task 13: Composition, env, ADR, runbook and staging smoke

**Files:**
- Modify:
  - `packages/config/src/env.ts` (+ test): `OFFRAMP_FEE_RECIPIENT`
  - `apps/api/src/compose.ts`, `apps/worker/src/compose.ts` (+ tests)
  - `deploy/*.env.example`
  - `apps/web/e2e/smoke.staging.spec.ts`
  - `tools/providerNames.test.ts` if needed
- Create: `docs/adr/0011-payouts-and-unknown-funding.md`, `docs/runbooks/payouts.md`

- [ ] **Step 1: Write failing tests:**
  - `OFFRAMP_FEE_RECIPIENT is required when PROVIDERS=real and must be a 0x-prefixed 40-hex address`; fakes default it to `0x000000000000000000000000000000000000fee1`
  - the api and worker composition roots wire OnSwitch `offramp` and `wallet.transfer` for real, and the fakes otherwise
  - production refuses the fake offramp (`assertComposable`)
  - the staging smoke spec adds `GET /v1/cashout/options` returns 200 for the smoke user
- [ ] **Step 2: ADR 0011.** Record D5–D8, the state table from Task 4 and the "commit before transfer" rule.
- [ ] **Step 3: Runbook `payouts.md`:**
  - what each state means
  - how to find stuck payouts (SQL over `payouts` by state and age)
  - pausing with `pnpm config:set feature_flags flags.json --actor … --reason …`
  - what `needs_review` asks of the operator: compare provider status, the chain and the ledger, then record the outcome. Phase 6 adds adjustments; until then escalate.
  - that `OFFRAMP_FEE_RECIPIENT` must be a wallet Settle controls
- [ ] **Step 4:** Run the full pipeline and web e2e. Expected: pass.
- [ ] **Step 5:** Commit `feat: wire cash-out end to end; ADR 0011 and payouts runbook`.

---

## Waiting on others (do not block this phase)

- **OnSwitch:**
  - confirm that a failed or reversed offramp refunds the deposit to `refund_address` (D7)
  - confirm whether the initiate rate holds for the 30-minute deposit window
  - confirm the duplicate-`reference` error shape
  - provide a separate staging account so the fixtures can be checked against live responses
- **Founder:**
  - set the real cash-out fee and Tier 3 limits with `config:set` before launch
  - create the fee-recipient wallet and set `OFFRAMP_FEE_RECIPIENT`
