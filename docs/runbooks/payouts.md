# Runbook: payouts (cash-out)

Design and the reasons behind each rule: ADR 0011. The state machine is `packages/domain/src/payouts/machine.ts`.
Run SQL as the owner (`psql "$DATABASE_URL"` from the box, owner env file). Amounts are micro-USD (1 USD = 1000000)
and NGN kobo. Never paste an account number, code or key into a ticket or chat.

## 1. States

| State | Meaning | Money |
|---|---|---|
| `reserved` | Confirmed; the amount is held (`user:reserved`). Waiting for `payout.initiate`. | held |
| `initiated` | The provider created the payout and gave a deposit address. `payout.fund` is queued. | held |
| `funding` | The USDC transfer is being made (committed before the call, never retried). | held |
| `funding_unknown` | The transfer's outcome is not known (timeout or crash). Resolved from provider status plus the chain. | held |
| `funded` | The deposit reached the provider. | left Settle (`sent` posted on failure, `complete` on success) |
| `processing` | The provider is paying the bank (`processing` or `scheduled`). | at provider |
| `completed` | Paid. Fee and completion posted; the user is told. | done |
| `failed` | Nothing was seen to leave. The reserve was released. See `failure_reason`. | back in balance |
| `returning` | The provider failed after taking the money; the refund is on its way to the user's wallet. | at provider, then back |
| `returned` | The refund landed and credited the balance. | back in balance |
| `needs_review` | The records contradict each other or something unexpected happened. A person decides. The reserve stays as it was. | see section 5 |

Automatic flags (a review alert, no state change, no money effect): a payout in `initiated`, `funded`, `processing`,
`funding_unknown` or `returning` for more than 48 hours, once per state; and a `payout.fund` job that died while its
payout was still `initiated` (nothing was sent), once.

## 2. Find stuck payouts

Open (still moving) payouts older than 15 minutes, oldest first:

```sql
select id, serial, state, provider_status, funding_mode, failure_reason,
       now() - updated_at as stale, now() - created_at as age
from payouts
where state not in ('completed', 'failed', 'returned', 'needs_review')
  and updated_at < now() - interval '15 minutes'
order by updated_at;
```

Everything waiting for a person:

```sql
select id, serial, state, failure_reason, amount_usd, updated_at from payouts
where state = 'needs_review' order by updated_at;
```

Normal waits: `reserved` is seconds; `initiated` is seconds when the fund job runs, and a deposit-address payout
whose deposit expired unfunded (the job never funds within 5 minutes of expiry) is released by the poll once the
window plus `depositGraceSeconds` has passed and the provider reports a failure; `funding` is up to `fundingStaleSeconds` (default 120 s);
`processing` is usually minutes (the user gets a "taking longer" email after `slowNoticeSeconds`).
`funding_unknown` resolves on its own once the chain scan reaches head and the deposit window plus
`depositGraceSeconds` has passed (up to about 30 minutes plus the grace). Anything beyond that, or `returning` for
hours, deserves a look. Failed `funding_unseen` and `transfer_rejected:*` payouts stay under a 7-day late watch
(section 6).

## 3. Read one payout's history

`payout_events` is append-only: one row per transition, with the event that caused it.

```sql
select e.at, e.from_state, e.to_state, e.event
from payout_events e join payouts p on p.id = e.payout_id
where p.serial = 'STL-XXXX-0000'   -- or: where e.payout_id = '<uuid>'
order by e.at, e.id;

select state, provider_status, funding_mode, failure_reason, deposit_address, deposit_amount_usd,
       deposit_expires_at, funding_from_block, transfer_ref, transfer_tx_hash,
       fee_version, risk_version, limits_version, initiated_at, funded_at, completed_at
from payouts where serial = 'STL-XXXX-0000';
```

The ledger side, for the same payout (keys are `payout:{id}:reserve|release|sent|complete|network_fee|late_sent`):

```sql
select j.idempotency_key, j.kind, j.created_at
from journal_entries j where j.idempotency_key like 'payout:<uuid>:%' order by j.created_at;
```

At most one of `release`, `sent` and `complete` exists per payout (`late_sent` can follow `release`).

## 4. Pause cash-outs

The kill switch refuses new quotes and confirms (`PAYOUTS_PAUSED`) and defers queued `payout.initiate` jobs.
Payouts already funded keep being tracked to the end.

Read the current flags first and change only `payoutsPaused`: every key is required, and writing stale values would
silently undo another switch that is currently set.

```sh
pnpm config:show        # copy the current feature_flags value into flags.json; set "payoutsPaused": true
pnpm config:set feature_flags flags.json --actor "<your name>" --reason "<why>"
```

Flags (all eight are required in the file; unknown keys are refused):

- `payoutsPaused`: the kill switch.
- `offrampFromAccount`: fund from the provider account (`from_account`) instead of a deposit-address transfer. Off by
  default; leave it off.
- `sendsPaused`: the kill switch for new sends and withdrawals (`SENDS_PAUSED`). Transfers already moving keep being resolved.
- `withdrawalsEnabled`: withdrawals to an external wallet (`transfers.md` section 6).
- `tier2Enabled`, `tier3Enabled`, `recoveryEnabled`, `tier2RequiresBvn`: Phase 5 (`compliance.md`). `tier3Enabled`
  stays off until a document vendor is wired.

Resume by setting `payoutsPaused` to `false` the same way. Check the result with `pnpm config:show`. The CLI needs the
owner `DATABASE_URL`. Optional: `--effective-from <ISO time>` schedules a change.

Other kinds use the same command (`fee_schedule`, `limit_tiers`, `risk_settings`). Every key of the kind is required.
`risk_settings` also holds the Phase 4 (People) settings, seeded by migration 0020:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `sendFeeBufferBps` | 15000 | 10 000 to 50 000 | Network-cost buffer reserved on a send: estimate x this / 10 000 |
| `sendFeeMinUsd` | "0.10" | > 0 | Smallest buffer, whatever the estimate |
| `minSendUsd` | "1.00" | > 0, <= tier 1 `perTxUsd` | Smallest send |
| `sendStaleSeconds` | 120 | 0 to 86 400 | A `sending` transfer older than this becomes `send_unknown` |
| `sendResolveSeconds` | 86400 | 3 600 to 604 800 | How long an unknown transfer is searched for on chain before review |
| `withdrawCoolingOffSeconds` | 86400 | 0 to 86 400 | Wait before a newly saved withdrawal address can be used |

and the Phase 5 settings, seeded by migrations 0026, 0028 and 0029 (`compliance.md`):

| Key | Default | Range | Meaning |
|---|---|---|---|
| `recoveryHoldSeconds` | 86400 | 0 to 86 400 | Money-out lock after a recovery changes a contact; also one recovery change per period |
| `recoveryAttemptSeconds` | 1800 | 0 to 86 400 | How long a recovery attempt (its cookie) lasts |
| `notMeTokenTtlSeconds` | 2592000 | 3 600 to 7 776 000 | How long an "It wasn't me" link works; also the hold on recovery after a press |
| `bvnMinConfidence` | 90 | 50 to 100 | Name confidence a BVN confirmation needs to match without review |
| `sanctionsMinAddresses` | 1000 | >= 1 | Fewest unique addresses a new sanctions list may have |
| `sanctionsMaxDropPct` | 20 | 1 to 100 | Largest drop a new sanctions list may make, in total and in the EVM family |

`limit_tiers` holds, for each of tiers `"1"`, `"2"` and `"3"`, `dailyUsd` and `perTxUsd` (money out, per Lagos day
and per transaction) and `inDailyUsd` (money in: a review threshold that opens a `receive_over_threshold` case and
never holds anything). Every amount is a string above 0, `perTxUsd` is at most `dailyUsd`, and each is at least the
lower tier's.
 Each write is a new version with
your name and reason. A quote keeps the versions it was made under. `config:set` refuses a value that would break the
cross-kind rules `minCashoutUsd <= tier 1 perTxUsd` and `minSendUsd <= tier 1 perTxUsd` (it prints which rule and writes nothing).

## 5. `needs_review`: what it asks of you

First, read the history (section 3) and the `failure_reason`. Then compare three records:

1. **The provider's status** for the payout (its dashboard, by our payout id, with the key that initiated it).
2. **The chain:** was there a USDC transfer on Base from the user's wallet to `deposit_address`, at least 12
   confirmations, of at least `deposit_amount_usd`? Look at `transfer_tx_hash` and the deposit address on a block
   explorer.
3. **The ledger:** which of `release`, `sent`, `complete`, `late_sent` posted (section 3), and the user's balance.

Then record the outcome in the ticket: what each source said, what you concluded, who decided. **Never post ledger
entries by hand and never edit `payouts`.** When the comparisons show money in the wrong place, the only correction
is an adjustment in the admin console ([reconciliation.md](reconciliation.md) section 4): one admin proposes it from a
template (for example **Credit user** or **Debit user**, naming the payout serial in the reason) and a **different**
admin approves it (an Owner from $100.00). Templates never touch `user:reserved`, so the reserve a `needs_review`
payout holds cannot be released by an adjustment: escalate that to the founder with the three comparisons. The money
is safe in every case (nothing is released by guessing).

How a payout reaches `needs_review`, from the machine and the workers:

| Cause | `failure_reason` | What it usually means |
|---|---|---|
| Initiate: rates drifted on a `from_account` payout | `drift` | The provider may already be pulling funds on terms we did not quote. Reserve held. |
| Initiate: job ran out of attempts | `initiate_dead` | The provider never gave a definitive answer (outage). Check whether a payment exists at the provider. |
| Initiate: rejected in `from_account` mode | `initiate_rejected:<code>`, `wallet_unavailable`, `bank_account_unavailable` | Money may be moving; a person decides. (In `deposit_address` mode these release instead and the state is `failed`.) |
| Provider says completed, then failed, reversed or blocked | none | Paid then reversed. Compare the bank outcome. |
| Transfer rejected after the provider already holds money, or transfer ok after the payout failed | none | The records disagree about whether the money left. Check the chain first. |
| Provider progress or completion on a `failed` payout | none | Money left after the reserve was released. Check the chain and the user's balance for a double credit. |
| `completed` on a `returning` or `returned` payout | none | Provider contradicts its own failure. |
| Late watch saw funding after release (`failed -> returning`, alert, not a review state) | `funding_unseen`, `transfer_rejected:<code>` | Expected rare path, section 6. |

`failure_reason` values on `failed` payouts (released, nothing sent): `drift` and `deposit_mismatch` (provider terms
differ from the quote), `initiate_rejected:<code>` and the two `_unavailable` reasons (deposit-address mode),
`transfer_rejected:<code>` (the wallet definitively refused the transfer; still watched, section 6), `funding_unseen`
(the transfer's outcome was unknown and the chain never showed it).

A deposit smaller than a `returning` payout's amount is not taken as its refund: it stays an ordinary payment (receipt
and payment email) and the payout keeps waiting. If no refund of the full amount comes, the 48 hour flag fires;
compare amounts on chain.

## 6. Late funding (`failed` with `funding_unseen` or `transfer_rejected:<code>`)

For 7 days after such a release the worker scans the deposit address. If the user's own wallet funded it late, the
payout becomes `returning` with an alert and the released amount is taken back (`late_sent`); the provider's refund
then credits the balance and the payout becomes `returned`. Expect this to be rare. If it does not return within 48
hours the stuck-payout flag fires. The user may receive two "back in your balance" emails here; that is expected.

## 7. The fee recipient

`OFFRAMP_FEE_RECIPIENT` (in `env/{environment}.env`) is the address the provider pays Settle's fee to. **It must be a
wallet Settle controls and can reach**, with its key held under the same custody rules as other Settle keys. It is
required with `PROVIDERS=real` (0x plus 40 hex); the api and worker refuse to start with the fake default
`0x000000000000000000000000000000000000fee1`. It is not in the database on purpose, so an admin edit can never
redirect fees. Changing it needs an env change and a redeploy of both the api and the worker; payouts already
initiated keep the recipient they were created with. Fees accumulate in `settle:fee_wallet` (ledger) and should match
the on-chain balance of this address (Phase 6 reconciliation).

## 8. After a deploy

`pnpm e2e:smoke` includes `GET /v1/cashout/options` for the smoke user (200). A failure there means the api cannot
read config or the bank accounts: check `pnpm config:show` first (all four kinds must have a version in effect).
