# Runbook: reconciliation and adjustments

Design and the reasons behind each rule: ADR 0014. The console's **Reconciliation** screen shows runs and cases; the
**Ledger** screen shows adjustments. Amounts are micro-USD in the database (1 USD = 1000000) and dollars in the
console. Read-only SQL runs as the owner (`psql "$DATABASE_URL"` from the box, owner env file), as in `payouts.md`.

**Never post an adjustment to make a case go away: the case closes when the cause is known.** An adjustment is the
correction of a cause you have found and written down, never a way to make the numbers agree.

## 1. Runs

The worker starts a run at :00, :15, :30 and :45 Lagos time, and within 30 s of **Run now** (Operations and up; a
second click while one is queued or running answers that a run is already running and names it). A run reads every
wallet's USDC balance on chain, compares it with the ledger, and runs the other checks (section 2). It never changes
money.

| Status | Meaning | What you do |
|---|---|---|
| `completed` | Every subject was read. | Nothing. |
| `partial` | At least one wallet (or the fee wallet) could not be read: the chain RPC timed out or refused. | Nothing at once. Cases still open from the wallets that were read. An unread wallet just waits: its two-run streak neither moves nor resets, and it is read again next run. |
| `failed` | The run stopped: `error_code` says why. | See below. |

- `failed` with `abandoned`: the worker died mid-run (a crash, a restart, the box rebooted). The next start already
  marked it and went on; nothing to do unless it repeats.
- `failed` with `deadline`: a run took over 10 minutes. Look at the RPC's latency and the number of wallets.
- `failed` with `stopped`: a deploy or restart stopped it. Not counted towards the alert.
- `failed` with `error`: an exception, also sent to Sentry. Read it there.
- **Two failed or partial runs in a row** (not counting `stopped`) raise `recon.run_degraded` (an alert). Check the
  loop health on the Overview (and the worker's healthcheck, `:4100/healthz`, which goes red when `recon` stops
  beating), the RPC (`EVM_RPC_BASE`), then the worker log:
  `docker compose -f compose.yml -f compose.{env}.yml logs --tail 200 worker | grep recon`.

The Overview's **Money held, ledger against chain** is the last completed run's two totals (all user wallets). They
differ by the in-flight amounts and by any open case; the $50.00 "tolerance" there is a display band only, never a
reason to leave a case.

## 2. Cases

A case opens with the alert `recon.case_opened` (error level; serial, kind and severity only). A wallet or fee-wallet
case opens only after **two runs in a row that read it** saw the same direction; every other kind opens on first
sight. Severity: `critical` for a shortfall of $1.00 or more, a negative balance, a reserve mismatch or a payout
mismatch; `info` below $1.00; `warn` otherwise. There is one unresolved case per kind and subject.

The case drawer shows the evidence: the ledger and chain figures of each run that saw it, the block read, the
in-flight items netted, and for a wallet the provider's own balance as a second witness (or `unknown`).

| Kind | Means | First check | Fixed by |
|---|---|---|---|
| `wallet_shortfall` | The chain holds less than the ledger says this wallet holds, beyond what is in flight. | The wallet's in-flight payouts and sends (section 3), then the provider balance in the evidence. A payout or send whose money left but whose ledger entry has not posted explains it once it posts. | Cause found and it is a user's over-credit (a double credit): **Debit user** (`debit_user`). Money gone and Settle covers it: **Settle covers the shortfall** (`holder_loss`). |
| `wallet_surplus` | The chain holds more than the ledger. In-flight items never explain a surplus. | Deposits to that address on a block explorer since the last credited one: a deposit the poller missed, a refund from the provider, a send from another wallet. | Attributed to the wallet's user (a missed deposit): **Credit user** (`credit_user`). Not yet attributed: **Hold the surplus** (`holder_surplus`), then **Move to user** (`suspense_to_user`) once you know whose it is (section 4). |
| `fee_wallet` | `settle:fee_wallet` differs from the balance of `OFFRAMP_FEE_RECIPIENT` on Base. | Was the fee wallet swept (money moved out on purpose)? Did the provider pay a fee late or in a batch? | A sweep: **Record a fee wallet sweep** (`fee_wallet_sweep`). A late fee: wait for the next runs; the case clears on its own. |
| `negative_balance` | A user's available balance is below zero. | The user's journal on the Ledger screen: which entry took it below zero. This is a bug, not drift. | No template. Escalate to the founder; resolve once the code fix and any correction are in. |
| `reserve_mismatch` | `user:reserved` does not equal the sum of the user's open reservations. | The user's payouts and sends in `reserved` to `funding_unknown` and their reserve and release entries. A bug. | No template (adjustments never touch `user:reserved`). Escalate to the founder. |
| `payout_mismatch` | A terminal payout's state disagrees with the provider's status, or the provider does not know it (`not_found`). Checked once, at least 10 minutes after the payout turned terminal; never cleared. | `payouts.md` section 3 (the history) and section 5 (the three comparisons). Section 5 below for payouts that never reached the provider. | Depends on the cause: usually a `credit_user` or `debit_user` once you know which way the money went. |
| `stuck_payout`, `stuck_transfer` | A payout or send has been non-terminal longer than `reconStuckSeconds`. | `payouts.md` sections 2 and 5, or `transfers.md` section 4. | No template. It clears when the item moves; resolve once it has. |
| `unsupported_asset` | A deposit of a token we do not credit is held on a user's wallet. | The deposit row (`select id, user_id, token_contract, raw_amount, created_at from deposits where id = '<subject>'`). | No template: the token is not in the ledger. Decide with the founder (return it to the sender, or leave it); resolve with what was decided. |

Re-checked kinds whose variance goes away show **Cleared on its own at {time}** but stay open: read why it cleared
(usually an in-flight item posted, or a deposit was credited late), then resolve with that reason. If the variance
comes back, the mark goes away. `payout_mismatch` never clears.

Actions on a case:

- **Escalate** (Support and up, no passkey check): marks it `escalated` and raises `recon.case_escalated`. Use it when
  the cause needs the founder.
- **Resolve** (Operations and up, passkey check, reason): only once the cause is known and written in the reason.
  A case with an adjustment waiting is resolved by that adjustment's approval; a `wallet_surplus` case still holding
  money in suspense cannot be resolved by hand (section 4).
- **Propose an adjustment** (Operations and up): only the templates for that kind are offered.

## 3. A wallet's in-flight items

```sql
-- payouts from the wallet's user whose money may have left and whose holder entry is not posted yet
select id, serial, state, amount_usd, failure_reason, initiated_at, funded_at, transfer_tx_hash, updated_at
from payouts where user_id = '<user id>' and state in ('funding','funding_unknown','funded','processing','needs_review','returning')
order by updated_at;
-- sends and withdrawals from the user that are not settled yet
select id, serial, kind, state, amount_usd, buffer_usd, tx_hash, sent_at
from transfers where user_id = '<user id>' and state not in ('completed','failed')
order by created_at;
```

A shortfall that one of these explains disappears when it settles (the case then shows "Cleared on its own"). Wait
for that before proposing anything.

## 4. Adjustments

One admin proposes (Operations and up), and a **different** admin approves or rejects (Operations and up; **an
Owner for $100.00 or more**, the config value `adjustmentOwnerAboveUsd`). Both need a passkey check and a reason. The
maker may cancel their own proposal. Approval posts the entry and records it on the case in one transaction.

- A proposal **7 days old or more expires**: the next approve or reject on it cancels it as expired, recorded as
  `system`, and you propose again. Until someone opens it and decides, an expired proposal still blocks a new one on
  its case.
- One live adjustment per case: a case with a proposal waiting refuses another.
- Anything that would take a user's available balance below zero is refused (`debit_user`, or reversing a credit
  they have spent). There is no debt; escalate to the founder. The same holds for `settle:fee_wallet` and each
  `holder:` account in the ledger: an approval that would take one below zero is refused.
- **Hold the surplus** (`holder_surplus`) and **Settle covers the shortfall** (`holder_loss`) linked to a wallet case must name that case's holder and move at
  most the case's amount (its latest run's difference).
- Users are not told about corrections.
- **Reverse** (on an approved adjustment's detail, Ledger screen) proposes the exact negation of what it posted; it
  needs a checker like any other. A reversal cannot itself be reversed, and an adjustment can be reversed once.

### Surplus held in suspense (per case)

Suspense is accounted **per `wallet_surplus` case**: what the case holds is the sum of its approved adjustments'
`settle:suspense` postings.

1. **Hold the surplus** (`holder_surplus`) books the wallet's extra money into `settle:suspense`. It must be linked
   to a `wallet_surplus` case, and a case holds one at a time. The case stays **open** with the money held.
2. **Move to user** (`suspense_to_user`) is offered on that case once you know whose the money is. It must be linked
   to the same case, and cannot move more than the case holds. Approving a move that brings the case's held amount to
   0 resolves the case; a partial move leaves it open.
3. A `wallet_surplus` case holding money cannot be resolved by hand: move it, or reverse the `holder_surplus` (only
   while the case still holds at least its amount).
4. **A resolved case is never reopened**, and anything that would change what a resolved case holds is refused. So
   if money was moved to the wrong user and the case has resolved, do not reverse the move: propose **Debit user**
   on the wrong user and **Credit user** to the right one, each with the case serial in the reason. Between the two
   approvals the holder's ledger is off by the amount (one user debited, the other not yet credited), and a run in
   that window reports it: propose both together and approve them promptly, one after the other.

## 5. Payouts that never reached the provider

A `failed` payout with no `initiated_at` was given up at initiate (the reserve was released, nothing was funded).
Recon treats it like this:

- **Refused by the provider** (`failure_reason` `initiate_rejected:<code>`): never checked. The offramp only answers
  "rejected" after the provider says it holds no such payment, so there is nothing to compare.
- **Given up before the call** (`wallet_unavailable`, `bank_account_unavailable`): still checked, because an earlier
  attempt whose answer was lost may have created the payment. "Not found" is the expected answer and opens nothing.
  Any other answer is compared as usual, so a `payout_mismatch` here (say `provider: completed`) is real:
  `payouts.md` section 5.

So a `payout_mismatch` with `ours: failed`, `provider: not_found` now always concerns a payout we recorded as
initiated: treat it as real.

## 6. After a deploy (staging)

Run one reconciliation by hand (**Run now**), wait for it to finish, and check that **Money held, ledger against
chain** on the Overview matches the staging wallets. On `PROVIDERS=fake` the fake chain derives balances from the
deposits and transfers it recorded, so a funded wallet matches without any setup.
