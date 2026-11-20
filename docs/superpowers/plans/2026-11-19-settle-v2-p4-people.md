# Settle V2 Phase 4: People Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A signed-in user can:
- send dollars to another Settle user by username, paying a network cost they see before confirming
- request money from another Settle user, or with a link anyone can pay
- show payers a trust profile they control
- once on Tier 2, withdraw to their own crypto wallet, with screening and a 24-hour cooling-off period on new addresses

No retry can ever move money twice, and the recipient is credited exactly once.

**Architecture:** Same modular monolith (ports and adapters, double-entry ledger, Postgres outbox).
- One new money flow, the **outgoing transfer**. It covers both a send to a Settle user and a withdrawal to an external address, because both are one `WalletProvider.transfer` to an address. It is modelled on the Phase 3 payout:
  - a pure state machine in `domain`
  - use cases in `application`
  - one never-retried job and a poll loop in the worker
- New ports: `WalletProvider.estimateFee` and `ScreeningProvider`. A real screening provider is not chosen (spec §16), so the port is wired with a fake and a fail-closed "unconfigured" adapter.
- The recipient of a send is credited by the existing deposit observation (spec §7.1, §15.3), linked to the send by transaction hash.

Every transition is one database transaction: state change, postings and outbox messages together.

**Tech Stack:** As Phase 3. No new dependencies.

**Spec:** [docs/superpowers/specs/2026-11-16-settle-v2-build-design.md](../specs/2026-11-16-settle-v2-build-design.md): §5.2, §6, §7.1, §7.3, §8, §9 (step-up, public profile), §10, §12, §15.3, §15.7, §15.8. Also read:
- [roadmap row 4](2026-11-16-settle-v2-roadmap.md)
- [docs/v2/vision.md](../../v2/vision.md) §5 People and the 2026-11-16 decisions (the sender pays the network fee)
- [docs/v2/onswitch-capabilities.md](../../v2/onswitch-capabilities.md) §2.5 (transfers), and the `POST /wallet/fee` row
- [docs/v2/design/settle-app.html](../../v2/design/settle-app.html): the Send screens (`send.pick`, `send.amount`, `send.confirm`, `send.done`), the Request screens (`request.amount`, `request.link`, `request.status`), the payer page's "You're paying" block, and Settings › Privacy
- [docs/v2/design/settle-comms.html](../../v2/design/settle-comms.html): the "Received money" and "Payment request" messages
- ADRs 0004 (Unknown outcomes), 0005 (sessions and step-up), 0011 (payouts and unknown funding). Sends reuse its rules.

**Branching:** `p4-people`, cut from `staging` after PR #5. The PR targets `staging`.

## Decisions made for this phase (controller calls; the founder can overturn them)

| # | Decision | Why | Cost if wrong |
|---|---|---|---|
| D1 | **One `transfers` flow, with `kind` `send` or `withdraw`.**<br>• A send's destination is the recipient user's Base address. A withdrawal's is a saved external address.<br>• Both use the same state machine, ledger entries, job and poll. Only the confirm checks and the labels differ. | Both are one `WalletProvider.transfer(base:usdc)` with the same Unknown rules (spec §15.7: "same `Unknown` rules as §7.3"). | Splitting later is mechanical. |
| D2 | **Network cost.**<br>• Quote time: `buffer = max(estimate × sendFeeBufferBps / 10 000, sendFeeMinUsd)`, rounded up to the cent. The user sees and reserves `amount + buffer` ("Network cost $0.05 · You pay $50.05").<br>• Completion: the **actual** fee is measured from the chain. This is the sum of USDC transfers out of the sender's Base address in the same transaction, other than the principal (§15.8).<br>• The user is charged `min(actual, buffer)`, and the rest of the buffer is released. **If the actual fee exceeds the buffer, Settle absorbs the excess** (Dr `settle:network_costs`). | §7.3 steps 1 and 4. The user is never charged more than they were shown. | The excess is a monitored cost. Raise the buffer in config. |
| D3 | **Seeded config, as version 2 of `risk_settings` and `feature_flags`.** Migration 0020 writes them by copying the current latest version of each kind and adding the new keys, so owner-set values survive:<br>• risk: `sendFeeBufferBps: 15000`, `sendFeeMinUsd: "0.10"`, `minSendUsd: "1.00"`, `sendStaleSeconds: 120`, `sendResolveSeconds: 86400`, `withdrawCoolingOffSeconds: 86400`<br>• flags: `sendsPaused: false`, `withdrawalsEnabled: false` | §7.3 defaults (1.5×, at least $0.10). §15.7 (24 h cooling-off). Withdrawals stay off until a real screening provider exists. | `config:set`. No code change. |
| D4 | **The transfer is never retried, and the state is committed before the call.** The `transfer.send` job (`maxAttempts: 1`):<br>1. Advances `reserved → sending` and stores `from_block` (the chain head), then **commits**.<br>2. Calls `transfer`.<br>3. Records the answer.<br><br>A `sending` row older than `sendStaleSeconds` becomes `send_unknown`. | ADR 0004, same as payout D5. | — |
| D5 | **`send_unknown` is resolved from the chain alone.** The evidence is one confirmed (≥12) USDC transfer of **exactly** `amount`, from the sender's own Base address to the destination, in a block ≥ `from_block`. It moves the transfer to `sent`.<br>• If no evidence appears by `created_at + sendResolveSeconds` (and the scan has reached head), the transfer goes to **`send_unseen`, with the reserve held** (a review state in which nothing has been posted past the reserve). It is never auto-released: `/wallet/transfer` has no client reference, so the provider could still execute.<br>• The poll keeps looking for late evidence on `send_unseen` for 7 days; only `send_unseen` + evidence → `sent`. `needs_review` is absorbing (no ledger effect ever follows it) and is where contradictions, `principal_missing` and evidence after `failed` go. | §3: a timed-out transfer is never retried and is resolved by observation. Unlike a payout there is no deposit window that proves absence. | A person resolves it (Phase 6 console; the runbook until then). |
| D6 | **Ledger** (keys `transfer:{id}:reserve`, `:release`, `:sent`, `:complete`):<br>• reserve: Dr `user:available` / Cr `user:reserved`, `amount + buffer`<br>• release (failure before any money moved): the reverse, `amount + buffer`<br>• sent: Dr `user:reserved` / Cr `holder:{p}:{senderAcct}:USDC`, `amount`<br>• complete: Dr `user:reserved` `charged`; Dr `settle:network_costs` `excess`; Cr holder `actual`; Dr `user:reserved` / Cr `user:available` `buffer − charged`<br><br>Zero-amount postings are omitted. | §6, §7.3. Mirrors payout D8. The holder is the USDC holder (payout D9). | — |
| D7 | **The recipient is credited only by deposit observation.**<br>• `recordDeposit` first checks whether the confirmed transfer's tx hash belongs to a `sent`/`completed` send whose `recipient_user_id` is the owner.<br>• If so, it links `deposits.transfer_id` (set-once), skips intent matching and refund linking, and writes the receipt with **the send's serial** and the sender's display name as `payer_name`.<br>• If the deposit is recorded before the send knows its tx hash (the Unknown path), the send links the existing deposit when the hash becomes known, and the receipt's empty `payer_name` is filled once. | §7.3 step 3, §15.3: credited once, by observation. Both sides hold the same serial ("Tunde's receipt carries the same mark"). | In that rare late case the two receipts carry different serials. |
| D8 | **Request money.**<br>• (a) A request is a **payment link** (Phase 1 table) with amount, note and expiry (1, 7 or 30 days, or none), shown under Requests.<br>• (b) It may be **addressed to a Settle user** (`payment_links.requested_from`). That user is notified (`request_received`), sees it under Requests › For you, and pays with the Send flow pre-filled. The send carries `link_id`, and the link is marked `paid` when the recipient's deposit links to that send.<br>• (c) **Emailing a request to a non-Settle address is deferred to Phase 9**, which owns consent, unsubscribe and suppression for mail to strangers. | §15.7 "a payment link addressed to a person, with a notification". The comms design has both a push to a Settle user and an email to a stranger. Only the second needs abuse controls. | Phase 9 adds the email path to the same table. |
| D9 | **Trust profile.** `GET /public/:username` adds:<br>• `verifiedBank` (boolean; always true for anyone who signed up)<br>• `memberSince` (`YYYY-MM`, or null when hidden)<br>• `paymentsReceived` (count of the user's receipts, or null when hidden)<br><br>The user controls the last two in Settings › Privacy (`users.show_member_since`, `users.show_payments_received`, both default true). **The bank name is never shown** (spec §9 lists only a verified-bank flag; the prototype's "Kuda, verified" loses). There is no location field: Settle collects none. | §9, §15.7. Design: "Your verified name and username are always shown". | One column to add a field later. |
| D10 | **Withdraw to a crypto wallet.**<br>• Base USDC only (the transfer port's one asset).<br>• Settings › "Sending to a crypto wallet?", where crypto words are allowed (LOCKED copy rules).<br>• Requires: Tier ≥ 2, the `withdrawalsEnabled` flag, a saved address, and the address's `usable_from` (added + `withdrawCoolingOffSeconds`) in the past.<br>• Every address is screened when added **and** again at each withdrawal confirm. `blocked` refuses. `unknown` refuses with "We couldn't check this address right now", and nothing is reserved.<br>• Adding an address needs a step-up code and sends a security email.<br>• An address that belongs to a Settle user is refused (`ADDRESS_IS_SETTLE_USER`): send to their username instead. | §15.7. Re-screening at confirm catches an address listed after it was saved. | — |
| D11 | **`ScreeningProvider`.** `screenAddress({ chain, address }) → Outcome<{ result: "clear" | "blocked" }>`.<br>• The launch adapter is `createUnconfiguredScreening()`, which always answers `unknown`. With `PROVIDERS=real`, withdrawals therefore fail closed until a provider is chosen.<br>• The fake reads a blocked list from the fake store, set by a test route. | §16: the provider choice is pending. The roadmap rule says wire it, never guess it. | The real adapter is one package. |
| D12 | **Limits.**<br>• Sends and withdrawals count against the same tier limits as cash-outs: per transaction, and per Lagos day.<br>• `usedToday = payouts.usedToday + transfers.usedToday`. Transfers count unless `failed`.<br>• Limits apply to `amount`. The balance check is `amount + buffer ≤ available`.<br>• The per-user mutex is the Phase 3 `users` row `FOR UPDATE`, shared with cash-out confirm. `money_out_locked_until` is checked too. | Prototype: "Left to cash out or send today". Payout D13. | — |
| D13 | **Step-up purposes** grow to `cash_out`, `send`, `withdraw` and `add_withdraw_address`.<br>• Send and withdraw codes are bound to the **transfer quote** id.<br>• Address codes are bound to the **pending address** id. | §9: a fresh code for send and for destination changes. | — |
| D14 | **Kill switch `sendsPaused`** refuses new send and withdraw quotes and confirms (`SENDS_PAUSED`) and defers queued `transfer.send` jobs. Transfers already `sending` or later keep being resolved. | §8. | — |
| D15 | **Display statuses** for a transfer:<br>• `on_its_way`: `reserved`, `sending`, `sent`<br>• `arrived`: `completed`<br>• `checking`: `send_unknown`, `send_unseen`, `needs_review`<br>• `back_in_balance`: `failed`<br><br>The done screen says "On its way to Tunde" until `completed`, then "Tunde has it now". | The prototype's done screen claims arrival immediately. Settle never claims what it hasn't observed (LOCKED: every failure says where the money is). | Copy only. |
| D16 | **Fake wallet changes** (needed to test the fee and the evidence rules):<br>• `transfer` emits the principal **from the account's own Base address**, plus a second USDC transfer in the same tx (log index 1) of `FAKE_NETWORK_FEE = $0.06` to a fixed fee sink.<br>• `estimateFee` returns `$0.05`.<br>• Magic cents stay as they are: .77 moves the money and answers `unknown`; .78 answers `unknown` and moves nothing. | The fee is > the $0.05 estimate and < the $0.10 minimum buffer, so the e2e shows a partial release. | Fake only. |

## Global Constraints

- The dependency rule (`contracts ← domain ← application ← {persistence, adapters/*} ← apps/*`) stays enforced by dependency-cruiser (`pnpm depcruise`). Only composition roots import adapters, and a test that needs a real adapter lives in that adapter's package.
- A provider name may appear only in its adapter package, in env key names, in its webhook route path, and in the composition roots (`tools/providerNames.test.ts`).
- Every adapter call returns `Outcome` (`ok`, `rejected`, `unknown`) with a 10 s deadline. Provider message text never crosses the port.
- **ADR 0004:** `WalletProvider.transfer` is never retried, and `rejected` releases the reserve, so an adapter returns `rejected` only when nothing can have moved.
- Amounts cross ports and live in the database as integer micro-USD (`Usd`, bigint). User-facing amounts are whole cents.
- Every ledger entry goes through `LedgerRepo.post` with an idempotency key from its cause: `transfer:{id}:reserve|release|sent|complete`.
- No user id is ever accepted from a request body. Routes take it from `requireSession`. A recipient is named by username or saved-address id, never by a user id.
- No secret, code, contact, account number or full wallet address is ever logged. Logs carry the transfer id and serial only.
- No test or tool calls a live provider. The OnSwitch `estimateFee` adapter is built from the documented shape (`POST /wallet/fee` → `estimated_fee`). Its fixture is marked "from docs, verify on staging".
- **Copy:** no crypto words, except inside "Sending to a crypto wallet?" in Settings. Never name a provider. Every failure says where the money is. The network cost is "set by the network and can change" (prototype). "The sender pays" is shown before confirming.
- Use test-driven development: a failing test before code, for every task.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A send's tx is observed as a deposit before the job records the tx hash** (the fake confirms inside `transfer`, and a real indexer can be fast). The recipient is credited once, the send links to that deposit, and the receipt ends up with the sender's name (Task 7, test `a deposit seen before the send records its hash is linked, not credited twice`).
2. **A send of exactly the amount of an open payer intent for the recipient.** It must not consume the intent, which belongs to an outside payer (Task 7, test `a send never matches a payer intent`).
3. **A cash-out and a send confirmed at the same time** on a balance that covers only one. Exactly one succeeds, and the daily limit counts both (Task 6, test `a send and a cash-out confirmed together cannot overspend`).
4. **The actual network fee exceeds the buffer, or is zero, or the principal is missing from the tx.** Excess is absorbed and a zero fee releases the whole buffer. A missing principal goes to `needs_review` and never completes (Task 7 tests, Task 4 property test).
5. **A withdrawal address is screened clear when added and listed before it is used.** The confirm re-screens and refuses, and nothing is reserved (Task 8, test `an address blocked after it was saved is refused at confirm`).

---

### Task 1: Config, contracts and step-up purposes

**Files:**
- Modify:
  - `packages/contracts/src/config.ts` (+ test)
  - `packages/contracts/src/api.ts`
  - `packages/contracts/src/errors.ts`
  - `packages/ports/src/repos.ts` (`StepUpPurpose`)
  - `apps/api/src/routes/stepUp.ts` (+ test)
  - `tools/config` (examples, tests)
  - `docs/runbooks/payouts.md` (config section)
- Create: `packages/persistence/migrations/0020_config_people.sql` (+ migration test)

**Interfaces:**
- `riskSettingsShape` gains:
  - `sendFeeBufferBps` (int, 10 000–50 000)
  - `sendFeeMinUsd` (usdString, > 0)
  - `minSendUsd` (usdString, > 0)
  - `sendStaleSeconds` (`seconds`)
  - `sendResolveSeconds` (int, 3 600–604 800)
  - `withdrawCoolingOffSeconds` (`seconds`)
- `featureFlagsShape` gains `sendsPaused: boolean` and `withdrawalsEnabled: boolean`. Both shapes stay `.strict()`, and every key is required.
- `limitsConflictWithRisk` also fails when `minSendUsd` exceeds tier 1's `perTxUsd`.
- `StepUpPurpose = "cash_out" | "send" | "withdraw" | "add_withdraw_address"`. `StepUpCodeBody.purpose` is `z.enum` of the same four.
- Error codes: `SENDS_PAUSED`, `RECIPIENT_NOT_FOUND`, `RECIPIENT_NOT_READY`, `CANNOT_SEND_TO_SELF`, `TIER_REQUIRED`, `WITHDRAWALS_OFF`, `ADDRESS_INVALID`, `ADDRESS_COOLING_OFF` (with `usableFrom`), `ADDRESS_BLOCKED`, `ADDRESS_IS_SETTLE_USER`, `SCREENING_UNAVAILABLE`, `REQUEST_NOT_FOUND`.
- Migration 0020:
  - For `risk_settings` and `feature_flags`, insert version `max + 1` = the latest version's `value || <new keys with D3 values>`, with `effective_from = greatest(now(), latest.effective_from)`, `actor 'migration'` and `reason 'phase 4 settings'`.
  - Widen the `step_up_codes.purpose` CHECK to the four purposes.

- [ ] **Step 1: Write failing tests:**
  - `risk settings without the phase 4 keys are rejected`
  - `minSendUsd above tier 1 per-transaction is a conflict`
  - `migration 0020 keeps an owner-set driftToleranceBps and adds the new keys`: set v2 = 75 bps before migrating; the effective v3 has 75 and `sendFeeBufferBps` 15000
  - `step-up code accepts purpose send and rejects purpose transfer`
  - `config:set accepts the phase 4 example files`
- [ ] **Step 2:** Implement. Update the config examples and the runbook's config table. Run `pnpm turbo build typecheck lint test`. Expected: pass.
- [ ] **Step 3:** Commit `feat(config): send, withdraw and screening settings; step-up purposes for money out`.

### Task 2: Ports and fakes: fee estimate, screening, honest fake transfers

**Files:**
- Modify:
  - `packages/ports/src/providers.ts`
  - `packages/fakes/src/fakeWallet.ts`
  - `packages/fakes/src/fakes.test.ts`
  - the wallet conformance suite (wherever `transfer` conformance lives in `packages/fakes`)
  - `apps/api/src/routes/testing.ts` (+ test)
  - `apps/api/src/compose.ts`
  - `apps/worker/src/compose.ts`
- Create:
  - `packages/fakes/src/fakeScreening.ts`
  - `packages/application/src/screening/unconfigured.ts` (+ test)

**Interfaces:**
- `WalletProvider.estimateFee(i: { providerAccountId: string; to: string; asset: "base:usdc"; amount: Usd }): Promise<Outcome<Usd>>`. It is read-only, so retry is safe.
- `ScreeningProvider { manifest: { provider: string; chains: Chain[] }; screenAddress(i: { chain: Chain; address: string }): Promise<Outcome<{ result: "clear" | "blocked" }>> }`.
- `createUnconfiguredScreening(): ScreeningProvider` answers `unknown("no screening provider configured")` for every call. It lives in `application` because it names no provider.
- Fake wallet per D16. Export `FAKE_NETWORK_FEE: Usd = 60_000n` and `FAKE_FEE_SINK` (a fixed 0x address that no fake wallet owns).
- `createFakeScreening({ db | store })` blocks the addresses in fake-store namespace `screening-blocked`.
- Test routes:
  - `POST /v1/_test/screening/block {address}`
  - `POST /v1/_test/users/tier {username, tier}`: sets `users.tier`
- Composition roots wire `screening`: the fake when `PROVIDERS=fake`, `createUnconfiguredScreening()` when `real`.

- [ ] **Step 1: Write failing tests:**
  - `a fake transfer's principal comes from the sender's own base address`
  - `a fake transfer carries a $0.06 fee transfer in the same tx at log index 1`
  - `a .77 transfer still emits both transfers and answers unknown`
  - `estimateFee on the fake is $0.05`
  - `fake screening is clear by default and blocked after the test route`
  - `unconfigured screening is always unknown`
  - `the real-mode composition root wires unconfigured screening`
- [ ] **Step 2:** Implement. Update any Phase 3 test that relied on a random `from`. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(ports): fee estimate and screening ports; fake transfers come from the sender and carry a fee`.

### Task 3: OnSwitch fee estimate adapter

**Files:**
- Modify:
  - `packages/adapter-onswitch/src/wallet.ts` (or `transfer.ts`, wherever `WalletProvider` is assembled)
  - `packages/adapter-onswitch/src/transfer.test.ts` (or a new `fee.test.ts`)
- Create: `packages/adapter-onswitch/src/fixtures/wallet-fee.json`, with a `// from docs, verify on staging` note in the test

**Interfaces:**
- `estimateFee` sends `POST /wallet/fee` with `{ wallet_id: providerAccountId, amount: <decimal string>, asset: "base:usdc" }`. Add `to` only if the docs list it; the capabilities doc lists `wallet_id, amount, asset`.
- It parses `estimated_fee` exactly: numbers arrive as source text (`numbersAsStrings`), so use `parseProviderUsd`, never a float. A value that isn't an exact micro-dollar is `unknown`.
- Mapping: 2xx with a fee → `ok`. A 400 → `rejected("FEE_UNAVAILABLE", <adapter-owned message>)`. Anything else, a timeout or a parse failure → `unknown`.
- Rate limit and deadline as the other adapter calls.

- [ ] **Step 1: Write failing tests:**
  - `0.18316 parses to 183160 micro-dollars`
  - `a fee with more than 6 decimals is unknown`
  - `a 400 is FEE_UNAVAILABLE and the provider's text does not cross the port`
  - `a 500 or timeout is unknown`
- [ ] **Step 2:** Implement. Run the adapter's tests and `pnpm depcruise`. Expected: pass.
- [ ] **Step 3:** Commit `feat(onswitch): network fee estimate`.

### Task 4: Transfer state machine and ledger entries (domain)

**Files:**
- Create:
  - `packages/domain/src/transfers/machine.ts` (+ `machine.test.ts`, `machine.property.test.ts`)
  - `packages/domain/src/ledger/transferEntries.ts` (+ test)
- Modify:
  - `packages/domain/src/index.ts`
  - `packages/contracts/src/ledger.ts` (`JournalKind` gains `transfer_reserve`, `transfer_release`, `transfer_sent`, `transfer_complete`)

**Interfaces:**
- `type TransferState = "reserved" | "sending" | "send_unknown" | "sent" | "completed" | "failed" | "needs_review"`.
- `type TransferEvent`:
  - `{ t: "precheck_failed"; reason: string }` (reserved → failed)
  - `{ t: "sending_started"; fromBlock: bigint }`
  - `{ t: "transfer_ok"; txHash: string | null }` (a null hash → `send_unknown`)
  - `{ t: "transfer_rejected"; code: string }`
  - `{ t: "transfer_unknown" }`
  - `{ t: "stale" }`
  - `{ t: "chain_seen"; txHash: string }`
  - `{ t: "chain_absent_past_window" }`
  - `{ t: "fee_measured"; feeUsd: Usd }`
  - `{ t: "principal_missing" }`
- `transition(state, event): { next: TransferState; effects: TransferEffect[] } | { conflict: true }`. `TransferEffect` is one of `post_release`, `post_sent`, `post_complete` or `flag_review`.
- Rules:
  - `precheck_failed` from `reserved` → `failed` (+ `post_release`)
  - `sending_started` from `reserved` → `sending`
  - `transfer_ok` with a hash from `sending` → `sent` (+ `post_sent`); with a null hash → `send_unknown`
  - `transfer_unknown` and `stale` from `sending` → `send_unknown`
  - `chain_seen` from `send_unknown` or `needs_review` → `sent` (+ `post_sent`)
  - `transfer_rejected` from `sending` → `failed` (+ `post_release`)
  - `transfer_rejected` from `send_unknown` → `needs_review` (a late refusal after Unknown is not believed)
  - `fee_measured` only from `sent` → `completed` (+ `post_complete`)
  - `principal_missing` from `sent` → `needs_review`
  - Every terminal state ignores repeats. An event that contradicts the state → `needs_review` (+ `flag_review`), never a release.
- Ledger builders, per D6:
  - `transferReserveEntry({ transferId, userId, amount, buffer })`
  - `transferReleaseEntry(...)`
  - `transferSentEntry({ transferId, userId, holderKey, amount })`
  - `transferCompleteEntry({ transferId, userId, holderKey, buffer, actualFee })`. `actualFee` may be 0n or greater than `buffer`.

- [ ] **Step 1: Write failing tests:**
  - `complete with fee below buffer charges the fee and releases the rest`
  - `complete with fee above buffer charges the buffer and posts the excess to network costs`
  - `complete with zero fee releases the whole buffer`
  - `a rejected answer after unknown goes to review, never release`
  - property test `any shuffled, duplicated event sequence ends in the same ledger as its canonical order` (fast-check, as the payout property test)
  - property test `reserve then release returns available to the start`
  - property test `no sequence releases after post_sent`
- [ ] **Step 2:** Implement. Run the domain tests. Expected: pass.
- [ ] **Step 3:** Commit `feat(domain): outgoing transfer state machine and ledger entries`.

### Task 5: Transfer persistence

**Files:**
- Create:
  - `packages/persistence/migrations/0021_transfers.sql`
  - `packages/persistence/src/repos/transferRepo.ts` (+ test)
- Modify:
  - `packages/ports/src/repos.ts`
  - `packages/persistence/src/repos/index.ts` (or wherever `Repos` is assembled)
  - `packages/persistence/src/repos/depositRepo.ts` (+ test)

**Interfaces:**
- Tables:
  - `transfer_quotes(id uuid pk, user_id, kind text CHECK (send|withdraw), recipient_user_id uuid NULL, withdraw_address_id uuid NULL, to_address text, amount_usd numeric(38,0) CHECK (>= 1000000), buffer_usd numeric(38,0), estimate_usd numeric(38,0), link_id uuid NULL, note text NULL CHECK (<= 80), risk_version, limits_version, flags_version, expires_at, used_at NULL, created_at)`
  - `transfers(id uuid pk, user_id, serial text unique, quote_id uuid unique references transfer_quotes, kind, recipient_user_id, withdraw_address_id, to_address, amount_usd, buffer_usd, link_id, note, state text CHECK (the 7 states), state_version int default 0, from_block numeric NULL, tx_hash text NULL, provider_ref text NULL, reported_fee_usd numeric NULL, actual_fee_usd numeric NULL, failure_reason text NULL, review_flagged_at NULL, created_at, sending_at, sent_at, completed_at, updated_at)`
    - partial unique index on `(tx_hash)` where not null
    - index on `(state)` where state is `sending`, `send_unknown`, `send_unseen`, `sent` or `needs_review`
  - `transfer_events(id, transfer_id, at, from_state, to_state, event jsonb)`, append-only by trigger, like `payout_events`
  - `deposits.transfer_id uuid NULL`, set-once (`UPDATE (transfer_id)` granted; guarded `WHERE transfer_id IS NULL`)
  - `receipts`: `UPDATE (payer_name)`, guarded `WHERE payer_name IS NULL`
  - Grants mirror 0017: SELECT and INSERT, plus column-level UPDATE on the mutable columns only.
- `TransferRepo`:
  - `insertQuote`, `getQuote(userId, id)`, `markQuoteUsed(id)`
  - `insert`, `get(id)`, `getForUser(userId, idOrSerial)`
  - `advance(id, fromVersion, patch, event): Promise<boolean>` (optimistic, writes the event row)
  - `listActive(states, limit)`
  - `usedToday(userId, since): Promise<Usd>` (sum of `amount_usd`, `state <> 'failed'`)
  - `sentWithHash(chain, txHash): Promise<TransferRecord | null>`
  - `recentRecipients(userId, limit)`: distinct recipients of the last sends, newest first
- `DepositRepo.linkTransfer(depositId, transferId): Promise<boolean>`, `DepositRepo.depositByTx(chain, txHash, toAddress)`, `ReceiptRepo.fillPayerName(depositId, name): Promise<boolean>` (or on `DepositRepo` if receipts live there).

- [ ] **Step 1: Write failing tests:**
  - `advance with a stale version is a conflict and writes no event`
  - `transfer_events rejects update and delete`
  - `usedToday ignores failed transfers`
  - `linkTransfer is set-once`
  - `fillPayerName never overwrites a name`
  - `a second transfer with the same tx hash is refused`
  - `settle_app cannot update a transfer's amount`
- [ ] **Step 2:** Implement. Run the persistence tests. Expected: pass.
- [ ] **Step 3:** Commit `feat(persistence): transfers, transfer quotes and events; deposit and receipt links`.

### Task 6: Recipients, quotes and confirm (send)

**Files:**
- Create:
  - `packages/application/src/transfers/recipients.ts`
  - `packages/application/src/transfers/quote.ts`
  - `packages/application/src/transfers/confirm.ts`
  - `packages/application/src/transfers/read.ts`
  - (+ tests for each)
- Modify:
  - `packages/domain/src/limits.ts` (+ test)
  - `packages/application/src/payouts/confirm.ts` (`usedToday` now includes transfers)
  - `packages/application/src/index.ts`

**Interfaces:**
- `findRecipient(deps, userId, rawUsername)` returns `{ username, displayName, verifiedBank: true }`, or one of `RECIPIENT_NOT_FOUND`, `CANNOT_SEND_TO_SELF`, `RECIPIENT_NOT_READY` (wallet not `ready`, or no Base address).
- `recentRecipients(deps, userId)` returns up to 5 `{ username, displayName, lastSentAt }`.
- `checkLimits`: `corridorMaxUsd` becomes optional (sends pass none), and `minUsd` is the caller's.
- `quoteSend(deps, userId, { username, amount, note?, linkId? })`:
  1. Resolve the config, then check: flags (`SENDS_PAUSED`), the recipient, whole cents, `minSendUsd`, and the limits preview.
  2. `estimateFee` from the sender's account to the recipient's Base address. Any non-ok → `rejected("FEE_UNAVAILABLE")`, and nothing is stored.
  3. Compute the buffer per D2.
  4. If `linkId` is given, it must be an open, unexpired link of the recipient, `requested_from` this user, with an amount equal to `amount`. Otherwise `REQUEST_NOT_FOUND`.
  5. Insert the quote with `expires_at = now + quoteTtlSeconds`.

  Returns `{ quoteId, amount, networkCost: buffer, total, recipient, expiresAt }`.
- `confirmTransfer(deps, userId, { quoteId, code })`, in **one** `uow.run`, modelled on `confirmCashout`:
  1. Lock the users row `FOR UPDATE`.
  2. Return the existing transfer if the quote was already used.
  3. Load and check the quote: unexpired (`QUOTE_EXPIRED`), `SENDS_PAUSED`, `MONEY_OUT_LOCKED`, sender wallet `ready`.
  4. `consumeStepUp(purpose = quote.kind, subjectId = quoteId)`.
  5. `checkLimits` against the quote's `limits_version`, with `usedToday = payouts + transfers` and `available ≥ amount + buffer`.
  6. Insert the transfer (`newSerial`, state `reserved`).
  7. `ensureAccount(userReserved)`, then post `transferReserveEntry`.
  8. Mark the quote used.
  9. Enqueue `transfer.send` with key `{transferId}`.

  Returns `{ transferId, serial, state }`.
- `getTransfer(deps, userId, idOrSerial)` returns `{ id, serial, kind, status (D15), amount, networkCost, charged, total, recipient: { username, displayName } | { address: "0x12…ab34", label }, note, createdAt, completedAt }`. The full address, tx hash and provider ref are never returned.

- [ ] **Step 1: Write failing tests:**
  - `a send and a cash-out confirmed together cannot overspend`: balance $60, a $50 send quote and a $50 cash-out quote confirmed through `Promise.all` on two connections. Exactly one succeeds.
  - `the daily limit counts sends and cash-outs together`
  - `confirming the same quote twice returns one transfer` (in parallel)
  - `the quote's buffer is max(estimate × 1.5, $0.10) rounded up to the cent`: estimate $0.05 → $0.10; estimate $0.18316 → $0.28
  - `sending to yourself is CANNOT_SEND_TO_SELF`
  - `a recipient without a ready wallet is RECIPIENT_NOT_READY`
  - `a fee estimate failure stores no quote`
  - `sendsPaused refuses quote and confirm`
  - `reserve, transfer row and outbox message commit together`
- [ ] **Step 2:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(send): recipients, quotes with a buffered network cost, confirm under the shared money-out lock`.

### Task 7: Worker: send, resolve, measure the fee, credit the recipient once

**Files:**
- Create:
  - `packages/application/src/transfers/send.ts`
  - `packages/application/src/transfers/resolve.ts`
  - `packages/application/src/transfers/complete.ts`
  - `packages/application/src/transfers/applyTransition.ts`
  - (+ tests)
  - `apps/worker/src/handlers/transferSend.ts` (+ test)
  - `apps/worker/src/loops/transferPoll.ts` (+ test)
- Modify:
  - `packages/application/src/deposits/recordDeposit.ts` (+ `deposits.test.ts`)
  - `apps/worker/src/handlers/notifyPaymentReceived.ts` (+ test)
  - `apps/worker/src/loops/outbox.ts`
  - `apps/worker/src/worker.ts`
  - `apps/worker/src/health.ts`
  - `packages/contracts/src/notifications.ts` (+ test)

**Interfaces:**
- `applyTransferTransition(r, transfer, event, ctx)` runs the machine, `advance`s and posts its effects in the caller's transaction (as the payout `applyTransition`). On `post_sent` with a known tx hash it also calls `linkSendDeposit` (below).
- `sendTransfer(deps, transferId): Promise<JobStep>` (`transfer.send`, `maxAttempts: 1`):
  1. If `sendsPaused`, defer 60 s.
  2. Read the chain head. Advance `reserved → sending` with `fromBlock`, then **commit**. A lost race does nothing.
  3. `wallet.transfer({ providerAccountId: sender's, to: to_address, asset: "base:usdc", amount })`.
  4. Record `transfer_ok` (store `tx_hash`, `provider_ref`, `reported_fee_usd`), `transfer_rejected` or `transfer_unknown`, retrying only the record on a lost race.
- `transferSendDead`: still `reserved` → alert a person once and set `review_flagged_at`. A `sending` row is left to the stale sweep.
- `resolveTransfers(deps)`, called by `transferPoll` every `payoutPollIntervalMs`, in batches of `payoutBatch`, isolating each transfer (one failure never aborts the page):
  - `sending` older than `sendStaleSeconds` → `stale` (→ `send_unknown`).
  - `send_unknown` and `send_unseen` (under 7 days) → `transfersTo(base, [to_address], from_block)`. `needs_review` is never scanned into a ledger effect (absorbing).
    - A transfer matching D5 → `chain_seen`.
    - A `send_unknown` past `created_at + sendResolveSeconds`, with a scan that reached head and no match → `chain_absent_past_window` (→ `send_unseen`, reserve held).
  - `sent` → `transfersInTx(base, tx_hash)`:
    - Fewer than 12 confirmations → wait.
    - Principal (from the sender's Base address, to `to_address`, exactly `amount`, USDC) missing → `principal_missing`.
    - Otherwise `fee = Σ other USDC transfers from the sender's address in that tx` → `fee_measured` (store `actual_fee_usd`).
- `linkSendDeposit(r, transfer)`: for a send, find the recipient's deposit with that tx hash and `to_address`. If present, `linkTransfer` it and `fillPayerName(sender's display name)`.
- `recordDeposit`, before intent matching and refund linking: if `r.transfers.sentWithHash(chain, txHash)` is a send whose `recipient_user_id === owner.userId` and `to_address` matches:
  - link the deposit
  - write the receipt with `serial = transfer.serial`, `payerName = sender displayName`, `linkId = transfer.link_id`
  - mark that fixed link paid
  - enqueue `notify.payment_received` with `{ payerName, note, via: "send" }`
  - skip the intent and the refund

  A transfer to the owner that isn't ours (not found) follows the existing path.
- `payment_received` render: with `via: "send"` the subject is `"{payer} sent you ${amount}"` and the pre-text is `"For {note}. It's in your balance now."` (or `"It's in your balance now."` with no note). This is the comms "Received money" copy. The handler reads `payer_name` from the receipt at send time, falling back to the payload.
- The worker registers `transfer.send` (`maxAttempts: 1`, dead handler `transferSendDead`) and loop heartbeat `transfers`, which appears in worker health only, never in api `/readyz`.

- [ ] **Step 1: Write failing tests:**
  - `a stale sending transfer is never sent twice`
  - `send_unknown with a matching chain transfer resolves to sent and completes with the measured fee`
  - `send_unknown with a same-amount transfer from someone else is not evidence`
  - `send_unknown past the window with no evidence goes to review with the reserve held`
  - `late evidence on a send_unseen review moves it to sent`
  - `a deposit seen before the send records its hash is linked, not credited twice`: run the fake transfer, record the deposit, then record `transfer_ok`. One credit, `deposits.transfer_id` set, the receipt payer is the sender.
  - `a send never matches a payer intent`: the recipient has an open $50 intent; a $50 send leaves it open
  - `a send for a request marks the link paid`
  - `principal missing from the tx goes to review`
  - `paused defers the send job and still resolves sent transfers`
  - `the recipient email says "Ada Okafor sent you $50.00"`
- [ ] **Step 2:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(send): never-retried send job, chain-resolved unknowns, measured fees, recipient credited once`.

### Task 8: Withdrawal addresses and withdrawals

**Files:**
- Create:
  - `packages/persistence/migrations/0022_withdraw_addresses.sql`
  - `packages/persistence/src/repos/withdrawAddressRepo.ts` (+ test)
  - `packages/application/src/transfers/withdrawAddresses.ts` (+ test)
  - `packages/application/src/transfers/quoteWithdraw.ts` (+ test)
- Modify:
  - `packages/application/src/transfers/confirm.ts` (+ test)
  - `packages/contracts/src/notifications.ts` (+ test)
  - `apps/worker/src/handlers/` (a `notify.security` handler, or extend an existing notify handler)
  - `apps/api/src/routes/testing.ts`

**Interfaces:**
- `withdraw_addresses(id uuid pk, user_id, chain text CHECK (chain = 'base'), address text, label text NULL CHECK (<= 40), state text CHECK (pending|active|removed), usable_from timestamptz NULL, screened_at, created_at, activated_at, removed_at)`
  - unique `(user_id, chain, address)` where `state <> 'removed'`
  - `UPDATE (state, usable_from, screened_at, activated_at, removed_at)`
- `checkWithdrawAddress(deps, userId, { address, label? })`:
  1. Check `withdrawalsEnabled` (`WITHDRAWALS_OFF`) and tier ≥ 2 (`TIER_REQUIRED`).
  2. Validate the address with the EVM checksum rules in `adapter-evm`'s address helper. Move the pure part to `domain` if `application` can't import it (`ADDRESS_INVALID`).
  3. Refuse an address owned by a Settle user (`ADDRESS_IS_SETTLE_USER`).
  4. Screen it (`blocked` → `ADDRESS_BLOCKED`, `unknown` → `SCREENING_UNAVAILABLE`).
  5. Insert a `pending` row, expiring in 10 minutes.

  Returns `{ pendingId }`.
- `addWithdrawAddress(deps, userId, { pendingId, code })`:
  - `consumeStepUp("add_withdraw_address", pendingId)`
  - set the row `active` with `usable_from = now + withdrawCoolingOffSeconds`
  - enqueue `notify.security` with template `withdraw_address_added`

  Re-adding a removed address starts a new cooling-off period.
- `listWithdrawAddresses` returns `[{ id, label, address (full, for the owner only), usableFrom, coolingOff: boolean }]`. `removeWithdrawAddress(id)`.
- `quoteWithdraw(deps, userId, { addressId, amount })` is the same as `quoteSend` plus:
  - tier ≥ 2
  - `withdrawalsEnabled`
  - the address is active with `usable_from <= now` (`ADDRESS_COOLING_OFF { usableFrom }`)
- `confirmTransfer` for kind `withdraw` re-screens inside the confirm, before the reserve. The screening call is made **before** opening the transaction, and its result is passed in. Its verdict is required to be `clear`.
- Template `withdraw_address_added` (email and SMS, security):
  - subject "A new address was added to your Settle account"
  - lines: "It can receive money from you from {usableFrom, Lagos time}." and "If this wasn't you, remove it in Settings now. Nothing can be sent to it before then."
- Test route `POST /v1/_test/withdraw-addresses/ripen {username, address}` sets `usable_from` to now.

- [ ] **Step 1: Write failing tests:**
  - `tier 1 cannot add an address`
  - `an invalid checksum address is ADDRESS_INVALID`
  - `a Settle user's own address is refused`
  - `a blocked address is refused and nothing is stored`
  - `screening unavailable refuses with SCREENING_UNAVAILABLE`
  - `a new address cannot be used before its cooling-off ends`
  - `an address blocked after it was saved is refused at confirm`: nothing is reserved
  - `adding an address needs a code bound to that pending address`
  - `adding an address sends the security message`
  - `a withdrawal completes with the measured fee and no recipient credit`
- [ ] **Step 2:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(withdraw): screened addresses with cooling-off, Tier 2 withdrawals`.

### Task 9: Requests and the trust profile

**Files:**
- Create: `packages/persistence/migrations/0023_requests_privacy.sql`
- Modify:
  - `packages/application/src/links/links.ts` (+ test)
  - `packages/application/src/profile/profile.ts` (+ test)
  - `packages/persistence/src/repos/linkRepo.ts` (+ test)
  - `packages/persistence/src/repos/accountRepo.ts` (+ test)
  - `packages/contracts/src/notifications.ts` (+ test)
  - the worker notify handlers

**Interfaces:**
- Migration 0023:
  - `payment_links.requested_from uuid NULL REFERENCES users`
  - `payment_links.dismissed_at timestamptz NULL` (`UPDATE (dismissed_at)`)
  - `users.show_member_since boolean NOT NULL DEFAULT true`
  - `users.show_payments_received boolean NOT NULL DEFAULT true` (`UPDATE` on both)
- `createLink(deps, userId, { amount?, note?, expiresAt?, requestFrom?: string /* username */ })`:
  - `requestFrom` requires an amount
  - the username must exist, not be the requester, and be under 20 open requests from this requester (`VALIDATION`)
  - enqueue `notify.request_received` with key `link:{id}`
- `listRequests(deps, userId)` returns `{ sent: [{ id, slug, amount, note, expiresAt, status: "waiting" | "paid" | "expired" | "closed", requestedFrom: { username, displayName } | null, paidAt }], forYou: [{ id, from: { username, displayName }, amount, note, expiresAt }] }`.
  - `forYou` holds links `requested_from` me that are open, unexpired and not dismissed.
- `dismissRequest(deps, userId, linkId)` works only for the requested user.
- Template `request_received`:
  - subject `"{requester} requested ${amount}"`, plus ` for {note}` when there is a note
  - pre "Tap to review and pay."
  - link `{WEB_ORIGIN}/requests`
  - Email to an email contact, SMS to a phone contact (comms push copy, adapted).
- `getPublicProfile` returns `{ username, displayName, verifiedBank, memberSince: string | null, paymentsReceived: number | null }`.
  - `paymentsReceived` counts receipts (non-dust credits, sends included) and is read only when shown.
  - `verifiedBank` is true when a verified `bank_accounts` row exists. The bank name is never read.
- `setPrivacy(deps, userId, { showMemberSince?, showPaymentsReceived? })` and `getPrivacy`.

- [ ] **Step 1: Write failing tests:**
  - `a request to a username notifies that user once`
  - `a request to yourself is refused`
  - `a request for no amount to a user is refused`
  - `forYou excludes expired, paid and dismissed requests`
  - `only the requested user can dismiss`
  - `hiding member-since and payments-received removes them from the public profile`
  - `the public profile never contains the bank name, contact or balance`
- [ ] **Step 2:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(people): requests addressed to a user, and a trust profile people control`.

### Task 10: API routes and activity

**Files:**
- Create:
  - `apps/api/src/routes/people.ts`
  - `apps/api/src/routes/sends.ts`
  - `apps/api/src/routes/withdrawals.ts`
  - `apps/api/src/routes/requests.ts`
  - (+ tests for each)
- Modify:
  - `apps/api/src/app.ts`
  - `apps/api/src/routes/me.ts` (+ test)
  - `apps/api/src/routes/public.ts` (+ test)
  - `apps/api/src/routes/links.ts`
  - `packages/application/src/receipts/receipts.ts` (+ test)
  - `apps/api/src/middleware/*` (rate limits: `RATE.send`, `RATE.people`)

**Interfaces:**
- People and sends:
  - `GET /v1/people/:username` → `findRecipient`. Rate-limited per user.
  - `GET /v1/people/recent`
  - `POST /v1/sends/quotes {username, amount, note?, linkId?}`
  - `POST /v1/sends {quoteId, code}` → 201
  - `GET /v1/sends/:idOrSerial`
- Withdrawals:
  - `GET /v1/withdraw-addresses`
  - `POST /v1/withdraw-addresses/check {address, label?}`
  - `POST /v1/withdraw-addresses {pendingId, code}`
  - `DELETE /v1/withdraw-addresses/:id`
  - `POST /v1/withdrawals/quotes {addressId, amount}`
  - `POST /v1/withdrawals {quoteId, code}`
- Requests:
  - `GET /v1/requests`
  - `POST /v1/requests/:id/dismiss`
  - `POST /v1/links` accepts `requestFrom`
- Privacy:
  - `GET /v1/me/privacy`
  - `PATCH /v1/me/privacy`
- `GET /v1/public/:username` returns the D9 fields.
- `GET /v1/me` adds `canWithdraw: boolean` (tier ≥ 2 and flag on).
- `ActivityItem.kind` gains `sent` and `withdrawal`:
  - `sent`: label `Sent to {displayName}`, amount = `total` (amount + charged, or + buffer while pending), status per D15
  - `withdrawal`: label `To your wallet ···{last4 of address}`
  - A `received` row whose deposit is linked to a send has `payerName` = sender and `label` `From @{username}`.
- Every route: `requireSession`, origin check on writes, and zod bodies from `contracts`. No user id in any body.

- [ ] **Step 1: Write failing tests:**
  - `routes reject a body with userId`
  - `POST /sends without a session is 401`
  - `GET /people/:username never returns a user id or address`
  - `activity shows a send as Sent to Tunde Bakare with the total`
  - `the recipient's activity row says From @ada`
  - `withdrawals routes are 403 WITHDRAWALS_OFF when the flag is off`
- [ ] **Step 2:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(api): people, sends, withdrawals, requests and privacy routes; transfers in activity`.

### Task 11: Design the missing screens in the prototype

Every screen or state that Tasks 12 and 13 build is drawn first in the design canvas, the "Settle V2 Directions" artifact (https://claude.ai/artifact/6BSwQvbQ5WKJeLesJs9sic). Its `settle-app.html` is identical to `docs/v2/design/settle-app.html`: edit the repo copy, and the controller republishes it to the artifact after review. Tasks 12 and 13 build from these views. Copy its tokens, CSS, helpers and view system (`data-view`, the screen tabs, the per-view fill functions, the `states` gallery). Follow every rule in `docs/v2/design/LOCKED.md`: no icons, black and white, warn colour only for failure, Geist, the Mark only where something is vouched for, and no crypto words outside the crypto disclosure.

**Files:**
- Modify: `docs/v2/design/settle-app.html`

**Views to add or change:**

- **Send** (`send.*`):
  - `send.done` gets two states. "On its way to {first}." holds until arrival. Then it becomes "{first} has it now." (today's view). Add a `send.done.onway` state to the states list.
  - `send.checking`: "We're confirming this send. Your money is held until we know, and nothing is lost."
  - `send.back`: "This send didn't go through. ${total} is back in your balance."
  - `send.pick`: an inline error for an unknown username ("No one on Settle has that username.").
- **Request** (`request.*`):
  - `request.amount` gets a two-way choice at the top: "Anyone with the link can pay it" (default) or "Ask someone on Settle", which reveals an `@` field with the same look as `send.pick`.
  - `request.status` gets two groups:
    - "Sent": the existing rows, with a status chip Waiting, Paid or Expired, and "Anyone" when no person was asked.
    - "For you": each row is the Mark, name, amount and note, with "Pay" and "Not now".
- **Pay page** (`pay.page`): the trust list becomes:
  - "Name: Verified with their bank"
  - "On Settle since"
  - "Payments received"
  
  Remove the "Bank account: Kuda, verified" row. Show one variant with both optional rows hidden.
- **Settings:** a disclosure row "Sending to a crypto wallet?", shown only to Tier 2. It opens the new `crypto.*` views:
  - `crypto.list`:
    - the lede: "Send dollars as USDC on Base to a wallet you own. Settle checks every address, and a new address can receive money 24 hours after you add it."
    - address rows: label, `0x12…ab34`, and "Ready" or "Ready from {date, time}"
    - an empty state
    - "Add an address" and "Send to a wallet"
  - `crypto.add`: "Address on Base" and "Name it (optional)". Then the check, then the code step (reuse the existing code view pattern), then "Added. It can receive money from {date, time}."
  - `crypto.amount`, `crypto.confirm`, `crypto.done`, mirroring `cashout.*`:
    - confirm reads "You send ${amount} USDC on Base to {label} 0x12…ab34", "Network cost ${buffer}", "You pay ${total}".
    - done uses the same on-its-way and arrived pattern as Send.
  - Refusal states in the states gallery, each saying where the money is:
    - "We can't send to this address."
    - "We couldn't check this address right now. Nothing was sent. Try again later."
    - "That address belongs to someone on Settle. Send to their username instead."
- Every new view works in Paper and Dark, fits 400px with no sideways scroll, and has an entry in the screen's sub-nav and the states gallery.

- [ ] **Step 1:** Add the views. Open the file in a browser and check each new view in light and dark at 400px and at desktop width.
- [ ] **Step 2:** Run `grep -nE "USDC|Base|0x" docs/v2/design/settle-app.html`. Expected: hits only inside `crypto.*` views, the settings disclosure, and the existing payer-side crypto disclosure.
- [ ] **Step 3 (controller, after review):** Republish the artifact with the updated `settle-app.html`, leaving its other files unchanged.
- [ ] **Step 4:** Commit `design: Phase 4 screens (send states, requests for you, trust list, crypto withdraw)`.

### Task 12: Web: Send

**Files:**
- Create:
  - `apps/web/app/(app)/send/page.tsx` (one flow with steps pick → amount → confirm → done, like cash-out)
  - `apps/web/lib/send.ts` (+ test)
  - `apps/web/e2e/send.spec.ts`
- Modify:
  - `apps/web/app/(app)/home/page.tsx` (Send action; "Cash out and Send open after your first payment" stays)
  - `apps/web/app/(app)/activity/[serial]/page.tsx`
  - `apps/web/lib/copy.ts` (+ test)

**Interfaces and copy** (from `send.*` in settle-app.html, including the states added in Task 11):
- **pick:**
  - an `@` field; "Recent" from `/people/recent` (the Mark seeded by username, name, `@username`, date)
  - small print: "Arrives in seconds between Settle users. You see the small network cost before you send."
- **amount:** "To {name}, @{username}", the amount entry and an optional note. Over the limit → "Raise my limit" stays hidden until Phase 5; show the remaining amount instead, as cash-out does.
- **confirm:**
  - "You send {name}"
  - rows: "To @{username}, verified"; "For {note}"; "Network cost ${buffer}"; "You pay ${total}"; "Arrives In seconds"
  - small print: "The network cost goes to the network that carries the money, not to Settle. It's set by the network and can change."
  - then the code step (reuse `CodeFlow`); the button "Send ${amount}"
- **done:**
  - "On its way to {first name}." until `completed`, then "{first name} has it now."
  - the serial with its Mark, and "{first name}'s receipt carries the same mark."
  - "Left in your dollars ${available}"
- Failure copy names where the money is:
  - `checking`: "We're confirming this send. Your money is held until we know, and nothing is lost."
  - `back_in_balance`: "This send didn't go through. ${total} is back in your balance."
- Query `?to=username&amount=&note=&request=` pre-fills the flow (used by Requests).

- [ ] **Step 1: Write failing e2e and unit tests:**
  - `send.spec: Ada sends Tunde $50; the confirm shows $0.10 network cost and $50.10; the done screen reaches "Tunde has it now"; Ada's balance is $100 − $50 − $0.06; Tunde's balance is $50; both activity rows carry the same serial`
  - `send.spec: sending to an unknown username says no one has that username`
  - `send.spec: the screens fit 400px without sideways scroll (light and dark)`
  - unit: `total and the remaining limit format to whole cents`
- [ ] **Step 2:** Implement. Run `pnpm --filter @settle/web e2e` and the unit tests. Expected: pass.
- [ ] **Step 3:** Commit `feat(web): send to a Settle user`.

### Task 13: Web: Requests, Settings, trust profile, withdraw

**Files:**
- Create:
  - `apps/web/app/(app)/requests/page.tsx`
  - `apps/web/app/(app)/requests/new/page.tsx`
  - `apps/web/app/(app)/settings/page.tsx`
  - `apps/web/app/(app)/settings/privacy/page.tsx`
  - `apps/web/app/(app)/settings/crypto/page.tsx`
  - `apps/web/e2e/requests.spec.ts`
  - `apps/web/e2e/withdraw.spec.ts`
- Modify:
  - `apps/web/app/(app)/links/*` (redirect to `/requests`)
  - `apps/web/components/PayPage.tsx` (the "You're paying" block)
  - `apps/web/app/(app)/home/page.tsx` (Request action → `/requests/new`)
  - `apps/web/lib/copy.ts`

**Interfaces and copy:**
- **Requests › new** (`request.amount` and `request.link`):
  - "Anyone with the link can pay it", or "Ask someone on Settle" with an `@` field
  - amount, and "What's it for?"
  - "Link works for" chips: 1 day, 7 days (default), 30 days, No limit
  - "Copy link", plus "Done" → `/requests`
- **Requests:**
  - "Sent": each row is the Mark, name or "Anyone", amount, note, and a status chip (Waiting, Paid, Expired)
  - "For you": each row has "Pay" (→ `/send?to=…&amount=…&note=…&request=…`) and "Not now" (dismiss)
  - small print: "Requests also show in your activity on Home. We'll tell you the moment one is paid."
- **Pay page "You're paying" block:**
  - display name and `@username`
  - "Name — Verified with their bank" (when `verifiedBank`)
  - "On Settle since — {Month YYYY}" (when present)
  - "Payments received — {n}" (when present)
- **Settings › Privacy** (from the prototype):
  - "What payers see on your page"
  - "Your verified name and username are always shown, so payers know who they're paying."
  - switches "When you joined" and "Payments received {n} so far"
  - a preview of the block
  - "Payers never see your account number, email, phone or balance."
- **Settings:** rows Privacy and, only when `canWithdraw`, a disclosure "Sending to a crypto wallet?" → `/settings/crypto`.
- **Settings › crypto** (as designed in Task 11):
  - Lede: "Send dollars as USDC on Base to a wallet you own. Settle checks every address, and a new address can receive money 24 hours after you add it."
  - List: each row is the label, `0x12…ab34`, and "Ready" or "Ready from {date, time}"
  - "Add an address":
    - "Address on Base" and "Name it (optional)"
    - check, then code, then "Added. It can receive money from {date, time}."
  - Withdraw:
    - amount, then confirm ("You send ${amount} USDC on Base to {label} 0x12…ab34", "Network cost ${buffer}", "You pay ${total}")
    - code, then done
  - Refusals:
    - `ADDRESS_BLOCKED`: "We can't send to this address."
    - `SCREENING_UNAVAILABLE`: "We couldn't check this address right now. Nothing was sent. Try again later."
    - `ADDRESS_IS_SETTLE_USER`: "That address belongs to someone on Settle. Send to their username instead."

- [ ] **Step 1: Write failing e2e tests:**
  - `requests.spec: Ada asks @tunde for $25 for Prints; Tunde sees it under For you, pays it through Send; Ada's request shows Paid and her activity shows From @tunde`
  - `requests.spec: a link request with 1 day expiry shows on the pay page with the amount locked`
  - `requests.spec: hiding Payments received removes it from Ada's pay page`
  - `withdraw.spec: a Tier 2 user adds an address with a code; it is cooling off; after ripening, $20 withdraws and the balance drops by $20.06` (tier, flag and ripening through the test routes)
  - `withdraw.spec: a blocked address is refused and nothing is saved`
  - `withdraw.spec: a Tier 1 user sees no crypto wallet option`
  - `settings and requests screens fit 400px (light and dark)`
- [ ] **Step 2:** Implement. Run `pnpm --filter @settle/web e2e`. Expected: all specs pass.
- [ ] **Step 3:** Commit `feat(web): requests, privacy, trust profile and withdraw to a crypto wallet`.

### Task 14: Composition, ADR, runbook and roadmap

**Files:**
- Create:
  - `docs/adr/0012-outgoing-transfers.md`
  - `docs/runbooks/transfers.md`
- Modify:
  - `apps/worker/src/compose.test.ts`
  - `apps/api/src/compose.test.ts`
  - `docs/superpowers/plans/2026-11-16-settle-v2-roadmap.md` (link this plan in row 4, and the Phase 3 plan in row 3)
  - `apps/web/e2e/smoke.staging.spec.ts` (only the read-only parts: the public profile fields)

**Interfaces:**
- ADR 0012 records D1, D2, D4–D7, D10 and D11, and the rule that a `send_unseen` or `needs_review` send is never auto-released, and that `needs_review` is absorbing.
- The runbook covers:
  - how to read a `send_unknown`, `send_unseen` or `needs_review` transfer (`transfer_events`, the chain scan)
  - what evidence settles it
  - how to raise `sendFeeBufferBps`
  - how to turn withdrawals on once a screening adapter exists
  - the `sendsPaused` kill switch
- The PR's OnSwitch staging checklist adds:
  1. A wallet-to-wallet transfer between two OnSwitch wallets is an on-chain Base transaction that `ChainObserver` sees (otherwise the recipient is never credited).
  2. The principal comes from the sender's own Base address.
  3. How the network fee is charged: a USDC transfer in the same tx, or not.
  4. The `POST /wallet/fee` request and response shape.
  5. A transfer to an external address works for `base:usdc`.
- Composition tests:
  - with `PROVIDERS=real`, the screening adapter answers `unknown` and `withdrawalsEnabled` defaults off
  - `transfer.send` has `maxAttempts: 1`

- [ ] **Step 1: Write failing tests:**
  - `compose wires transfer.send with maxAttempts 1`
  - `real mode screening is unconfigured`
- [ ] **Step 2:** Implement. Write the docs. Run `pnpm turbo build typecheck lint test --force`, `pnpm depcruise` and `pnpm --filter @settle/web e2e`. Expected: all green.
- [ ] **Step 3:** Commit `docs: ADR 0012 outgoing transfers, transfers runbook, roadmap links`.
