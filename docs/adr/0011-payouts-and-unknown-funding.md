# ADR 0011: Payouts and unknown funding

Status: accepted for Phase 3 (cash-out). Covers decisions D5 to D8 of the Phase 3 plan, as built after review. Builds
on ADR 0002 (ledger), ADR 0004 (unknown outcomes) and ADR 0007 (config).

## Context

A cash-out moves money in two hops that Settle cannot make atomic: a USDC transfer from the user's wallet to the
offramp provider's deposit address, then the provider's bank payout. The transfer is the one call that can move money
and still answer `unknown` (a timeout, a crash mid-call). Getting it wrong either pays twice or releases a reserve for
money that has in fact left. The design below is written so that every doubtful case ends in "a person decides, the
reserve stays held", never in a guess.

## Decisions

### Commit before transfer (D5)

- The `payout.fund` job moves the payout `initiated -> funding` and **commits** before it calls
  `WalletProvider.transfer` (`maxAttempts: 1`). The transfer is never retried.
- **Transfer only after a winning advance.** The job calls `transfer` only if its own `funding_started` transition
  advanced the payout under the optimistic version check. A job that lost the race, or finds the payout in any other
  state, does nothing. A crash after the commit leaves the payout in `funding`; it is never funded a second time.
- A payout in `funding` for longer than `fundingStaleSeconds` becomes `funding_unknown`.
- **Never fund an expiring deposit.** The job does not fund a deposit address at or within 5 minutes of
  `deposit.expiresAt` (checked before the chain head read and again, with a fresh clock, before the advance). The
  payout stays `initiated`. Once `deposit.expiresAt + depositGraceSeconds` has passed, the poll tracks a
  deposit-address `initiated` payout, and a provider failure status releases it (`initiated` + failure without chain
  evidence). This is race-safe with the fund-once gate: a job that won the advance to `funding` first leaves nothing
  for tracking to apply.
- A `payout.fund` that dies while the payout is still `initiated` (nothing committed, nothing sent) alerts a person
  once, after the commit of its `review_flagged` marker, with no state or money change.
- `funding_from_block` is the chain head captured just before the transfer, so a scan covers any transfer the call
  may have made.

### `funding_unknown` is resolved from two independent sources (D6)

1. **Offramp status** by our payout id.
2. **`ChainObserver`:** confirmed transfers to the deposit address, scanned from `funding_from_block`.

Chain-evidence rules (the only evidence that can release a reserve):

- The asset is USDC on Base, and the transfer has at least 12 confirmations.
- "Seen" is a single transfer of at least the deposit amount. Dust, or several small transfers, never count: a stranger
  could otherwise mark a payout funded.
- "No transfer" holds only when the scan reached the chain head (`scannedTo` reached `head`). A scan that stopped
  early, or a failed read, concludes nothing.
- A provider failure status (`failed`, `reversed`, `blocked`) is read through the chain: seen means funded and then
  returning; not seen with the deposit window closed means failed and released; not seen with the window open changes
  nothing. An expired deposit can report `failed` though no money left.

If the status is `awaiting_deposit` after `deposit.expiresAt + depositGraceSeconds` and the chain shows no qualifying
transfer, nothing was sent: the payout is `failed` with `failure_reason = funding_unseen` and the reserve is released.

### Provider error codes (adapter to application)

- `PROVIDER_REJECTED` is **auth-only** (our own credentials were refused). It is never a definitive answer and never
  releases a reserve; the job retries and, when dead, goes to review.
- `PAYOUT_DECLINED` is a **genuine decline**: the adapter's post-refusal status read confirmed that no payment exists.
  In `deposit_address` mode that releases (nothing was sent). In `from_account` mode any rejection goes to review.
- `PAYOUT_NOT_FOUND` **never releases alone**. Payments are per API key (we initiate and read with the same key), so
  a not-found can also be a lookup problem; it changes nothing.
- Any other non-auth 4xx or unparseable body is `unknown`.
- **Transfers.** A `rejected` transfer releases the reserve, so `WalletProvider.transfer` returns `rejected` only when
  nothing can have moved: the adapter's own input checks (`INVALID_AMOUNT`, `INVALID_ADDRESS`, no call made) and a
  4xx carrying the refusal envelope (`success: false`), code `TRANSFER_REFUSED`. A 2xx with `success: false`, a 4xx
  whose body is not that envelope, and a 401/403 are `unknown`: the payout goes to `funding_unknown` and the chain
  decides. A refusal can still be wrong, so transfer-rejected releases are under the late funding watch.

### A failure after funding goes through `returning` (D7)

- When a provider failure is observed for funded money, `payout:{id}:sent` posts (Dr `user:reserved` / Cr holder: the
  money left) and the payout is `returning`.
- The provider refunds to `refund_address`, always the user's own Base address. The refund arrives as an ordinary
  deposit. `recordDeposit` credits `available` as usual and links the deposit to the payout.
- **Option B refund linking.** On entering `returning` (from tracking or from the late watch), the worker links the
  user's oldest unlinked, unclaimed base-USDC deposit created after `funded_at` (or after the release) with amount at
  least `amount_usd`, and applies `refund_observed` in the same transaction. The notifier re-reads at send time and
  skips deposits now linked to a payout. This closes the race where the refund lands before the payout is tracked.
  A genuine payment in that window can be mislabelled as a refund: the label changes, the money does not.
- A deposit smaller than the payout's `amount_usd` is not taken as a refund: it stays an ordinary payment (receipt
  and "you got paid") and the payout stays `returning`. This supersedes the plan's "short refund goes to review": a
  payer's small payment in the window would otherwise be mislabelled and the payout sent to review. The 48 hour flag
  below covers a refund that never comes. If the link to the deposit does not take, the deposit's transaction rolls
  back.
- A `completed` status on a `returning` payout goes to `needs_review`.
- A payout in `initiated`, `funded`, `processing`, `funding_unknown` or `returning` for more than 48 hours is flagged
  once per state for review (no state change, no money effect).

### Completion posting (D8)

`payout:{id}:complete` posts Dr `user:reserved` / Cr holder for the amount, and Dr `settle:fee_wallet` / Cr
`settle:fees` for the fee (the provider's reported `developer_fee.amount_usd`, else the quoted fee). The transfer's
network fee posts as `payout:{id}:network_fee`; Settle absorbs it. `release`, `sent` and `complete` each consume the
reserve, so at most one of them ever posts for a payout.

## The state table (final)

`packages/domain/src/payouts/machine.ts` is the truth; the machine is pure and emits data-only effects. States:
`reserved`, `initiated`, `funding`, `funding_unknown`, `funded`, `processing`, `completed`, `failed`, `returning`,
`returned`, `needs_review`. Terminal for the sweeps: `completed`, `failed`, `returned`, `needs_review`.

| From | Event | To | Effects |
|---|---|---|---|
| reserved | initiated, drift or deposit not ok | failed | post_release, notify_returned |
| reserved | initiated, deposit_address, ok | initiated | enqueue_fund |
| reserved | initiated, from_account, ok | funded | none |
| reserved | initiate_rejected | failed | post_release, notify_returned |
| reserved | initiate_review | needs_review | flag_review |
| initiated | funding_started | funding | none |
| initiated | status processing, scheduled or completed | funded, then the status applied | as below |
| initiated | status failure with chain-seen true | funded, then re-applied (returning) | post_sent |
| initiated | status failure without chain evidence | failed | post_release, notify_returned |
| funding | transfer ok | funded | none |
| funding | transfer rejected | failed | post_release, notify_returned |
| funding | transfer unknown, or funding_stale | funding_unknown | none |
| funding | status progress, or failure with chain-seen true | as from initiated | as above |
| funding | status failure without evidence | funding (never releases here) | none |
| funding_unknown | status awaiting_deposit, chain-seen true | funded | none |
| funding_unknown | status awaiting_deposit or failure, not seen, window closed | failed (`funding_unseen`) | post_release, notify_returned |
| funding_unknown | status awaiting_deposit or failure, not seen, window open | funding_unknown | none |
| funding_unknown | status failure, chain-seen true | returning | post_sent |
| funding_unknown | any progress status | funded, then the status applied | as below |
| funded, processing | status processing or scheduled | processing | none |
| funded, processing | status completed | completed | post_complete, notify_done |
| funded, processing | status failed, reversed or blocked | returning | post_sent |
| funded, processing | transfer rejected (contradiction) | needs_review | flag_review |
| returning | refund_observed, full | returned | notify_returned |
| returning | refund_observed, short (not emitted: a smaller deposit is never linked; kept as a guard) | needs_review | flag_review |
| returning | status completed (contradiction) | needs_review | flag_review |
| completed | status failed, reversed or blocked | needs_review | flag_review |
| failed | transfer ok (money left after release) | needs_review | flag_review |
| failed | late_transfer_seen | returning | post_late_sent, flag_review |
| failed | status processing, scheduled or completed (a webhook; the poll does not track `failed`) | needs_review | flag_review |
| returned | status completed | needs_review | flag_review |
| needs_review | anything | needs_review | none |

Every other pair stays put. Statuses can arrive twice, out of order, or unknown (an unknown status is never terminal);
a property test shows conflicting histories converge to `needs_review` with at most one consuming effect.

## Late funding watch

A payout released after a funding transfer was attempted may still be funded: a late broadcast of a transfer that
answered `unknown` (released as `funding_unseen`), or a transfer the provider refused wrongly (released as
`transfer_rejected:<code>`). Either would leave the user with both the released reserve and, later, the provider's
refund. So for 7 days after release the worker
keeps watching the deposit address: one batched chain scan per pass covers every watched address (up to 200 payouts,
5 scans), with a per-payout cursor kept `confirmations` behind the end of what was read.

A transfer counts only if it is from the user's own Base wallet, to the deposit address, at or after
`funding_from_block`, USDC, confirmed at least 12 deep, and a single transfer of at least the deposit amount. Then the
payout moves `failed -> returning`, the released amount is taken back with the ledger entry `payout_late_sent`
(key `payout:{id}:late_sent`: Dr `user:available` / Cr holder), and a person is alerted. The provider's refund then
credits `available` and returns the payout, once. The user may receive two "back in your balance" emails on this rare
path (one at release, one when the refund lands); both are true when sent. Only `funding_unseen` and
`transfer_rejected:*` releases are watched. On every other release path (drift or deposit mismatch at initiate, a
declined initiate, a never-funded provider failure, an expiring deposit that was never funded) no transfer was ever
attempted. A payout whose own work fails during a pass is logged and skipped; the rest of the page still runs.

## Consequences

- A crash, a timeout or a reordered webhook cannot make Settle fund twice or release money that left. The cost is that
  doubtful payouts wait (or reach `needs_review`) for a person; until Phase 6 adds adjustments, operators escalate.
- Payouts run on one chain scan per unresolved payout plus a 7-day batched late scan.
- Decisions that depend on provider behaviour are open with OnSwitch (below); each is safe if the answer is the
  unfavourable one, and costs a label or a review entry.

## Known open items for OnSwitch

Confirm on the staging account before launch:

1. `deposit.amount` equals the requested amount (fee-inclusive). A different amount cancels the payout with a release
   (`deposit_mismatch`), the safe direction.
2. A failed or reversed offramp refunds the deposit to `refund_address` (D7). A mislabelled match changes a label only.
3. The error shape of a duplicate `reference` (recovery matches any rejection mentioning reference or duplicate, then
   reads the status for our own uuid, so a wrong match costs one status read).
4. Status-by-reference works with the key that initiated the payout (payments are partitioned per key), and whether the
   initiate rate holds for the 30-minute deposit window.
5. A separate staging account, so fixtures can be checked against live responses.

The fee recipient (`OFFRAMP_FEE_RECIPIENT`) is process config, not database config, so an admin edit cannot redirect
fees. Production refuses the fake address.
