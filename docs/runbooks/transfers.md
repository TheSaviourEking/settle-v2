# Runbook: transfers (send and withdraw)

Design and the reasons behind each rule: ADR 0012. The state machine is `packages/domain/src/transfers/machine.ts`.
Run SQL as the owner (`psql "$DATABASE_URL"` from the box, owner env file). Amounts are micro-USD (1 USD = 1000000).
Never paste a key or a code into a ticket or chat. Addresses and transaction hashes are public chain data; keep them
out of application logs anyway.

## 1. States

| State | Meaning | Money |
|---|---|---|
| `reserved` | Confirmed; `amount + buffer` is held (`user:reserved`). Waiting for `transfer.send`. | held |
| `sending` | `sending` and `from_block` committed; the wallet call is being made (never retried). | held |
| `send_unknown` | The call timed out or the job crashed. Resolved from the chain alone. | held |
| `send_unseen` | No evidence by `created_at + sendResolveSeconds`. **Reserve held, never auto-released.** | held |
| `sent` | The principal left (hash known). The actual fee is being measured. | left Settle |
| `completed` | Fee settled, unused buffer returned. The recipient is credited by deposit observation. | done |
| `failed` | The wallet refused, or a check failed before the call. The reserve was released. | back in balance |
| `needs_review` | The records contradict each other. Absorbing: nothing is ever posted after it. | see section 4 |

User-facing statuses: `reserved`, `sending`, `sent` read "on its way"; `completed` is "arrived"; `send_unknown`,
`send_unseen` and `needs_review` read "checking"; `failed` is "back in your balance".

## 2. Find transfers that need you

```sql
select id, serial, kind, state, failure_reason, amount_usd, now() - updated_at as stale, review_flagged_at
from transfers
where state in ('send_unknown', 'send_unseen', 'needs_review')
   or (state in ('sending', 'sent', 'reserved') and updated_at < now() - interval '15 minutes')
order by updated_at;
```

Normal waits: `reserved` is seconds; `sending` is up to `sendStaleSeconds` (default 120 s); `send_unknown` resolves on
its own once the chain scan reaches head with the evidence, or after `sendResolveSeconds` (default 24 h) it becomes
`send_unseen`. `send_unseen` is watched for late evidence for 7 days. A review alert (`transfer.needs_review`, error
level) fires once per flag, and always when a transfer enters `needs_review` (even if it was already flagged as
`send_unseen` or as a sent transaction not found). A chain read failure is logged at warn (`outcome:
"chain_unreadable"`) and marks the poll pass failed, so a lasting RPC outage shows as a stale transfer-poll heartbeat.

## 3. Read one transfer

`transfer_events` is append-only: one row per transition, with the event that caused it.

```sql
select e.at, e.from_state, e.to_state, e.event
from transfer_events e join transfers t on t.id = e.transfer_id
where t.serial = 'STL-XXXX-0000'   -- or: where e.transfer_id = '<uuid>'
order by e.at, e.id;

select kind, state, to_address, amount_usd, buffer_usd, from_block, tx_hash, reported_fee_usd, actual_fee_usd,
       failure_reason, created_at, sending_at, sent_at, completed_at
from transfers where serial = 'STL-XXXX-0000';
```

The ledger side (keys `transfer:{id}:reserve|release|sent|complete`). At most one of `release` and `sent` exists, and
`complete` only follows `sent`:

```sql
select idempotency_key, kind, created_at from journal_entries
where idempotency_key like 'transfer:<uuid>:%' order by created_at;
```

The recipient's credit, for a `sent` or `completed` send:

```sql
select id, tx_hash, amount_usd, transfer_id, created_at from deposits where transfer_id = '<uuid>';
```

## 4. `send_unknown`, `send_unseen` and `needs_review`: what settles it

The only evidence is the chain. The wallet provider has no reference for our transfer, so its dashboard cannot say
"this transfer did not happen".

1. Get the sender's Base address (`wallet_addresses` for `user_id`), the destination (`to_address`) and `from_block`.
2. On a Base block explorer, look for a USDC transfer from the sender's address to `to_address`, in a block at or
   after `from_block`, of exactly `amount_usd`, with at least 12 confirmations.
3. Open the same transaction and check it carries the principal and what other USDC leaves the sender's address in it
   (that is the network fee).

What each result means:

| Chain shows | Meaning | What happens or what to do |
|---|---|---|
| The exact transfer | It executed. | `send_unknown` and `send_unseen` move to `sent` on their own at the next poll. A `needs_review` one does not: see below. |
| Nothing, scan at head, under the window | Not seen yet. | Wait. |
| Nothing after `sendResolveSeconds` | Probably did not execute, but the provider could still run it. | `send_unseen`, reserve held. Do not release by hand. Keep watching for 7 days. |
| A transfer of a different amount, or from another address | Not our evidence. | Ignore for matching; if it looks like our transfer, escalate. |
| The transaction lacks the principal (`principal_missing`) | The wallet reported a hash for something else. | `needs_review`. |
| Evidence after `failed` | Money left after the reserve was released. | `needs_review`: check the user's balance for a double credit. |

`needs_review` is absorbing. **Never post ledger entries by hand and never edit `transfers`.** Make the three
comparisons (chain, ledger entries from section 3, the user's balance) and write down what each said and your
conclusion. When money is in the wrong place, the only correction is an adjustment in the admin console
([reconciliation.md](reconciliation.md) section 4): one admin proposes it from a template (**Credit user** or
**Debit user**, naming the transfer serial in the reason) and a **different** admin approves it (an Owner from
$100.00). Templates never touch `user:reserved`, so a held reserve (a `needs_review` transfer, or one `send_unseen`
for more than 7 days with nothing on chain) cannot be released by an adjustment: escalate it to the founder with the
evidence package. It stays held; nobody releases it by hand.

## 5. Raise `sendFeeBufferBps`

If network costs exceed the buffer, Settle absorbs the excess (`settle:network_costs` grows). Every absorbed excess
logs `transfer.fee_absorbed` at error level and raises an ops alert (transfer id and serial only). An excess above
`max(10 x buffer, $1.00)` also sets the transfer's review flag (`transfer.needs_review` alert) so a person looks at
it; the transfer stays `completed` and its postings are not changed. Check:

```sql
select count(*), sum(actual_fee_usd - buffer_usd) as excess_micro_usd from transfers
where state = 'completed' and actual_fee_usd > buffer_usd;
```

Raise the buffer by writing a new `risk_settings` version. All keys of the kind are required (see
`docs/runbooks/payouts.md` section 4 for the key list and ranges; `sendFeeBufferBps` allows 10 000 to 50 000):

```sh
pnpm config:show                      # copy the current value into risk.json, change sendFeeBufferBps
pnpm config:set risk_settings risk.json --actor "<your name>" --reason "<why>"
```

New quotes use the new version; a quote already made keeps the one it was made under.

## 6. Turn withdrawals on

Withdrawals ship off (`withdrawalsEnabled: false`). With `PROVIDERS=real`, addresses are screened against our own copy
of the OFAC sanctions list (Phase 5, ADR 0013; no vendor key is needed): until the worker's first clean load, or 48 h
after the list was last confirmed, every withdrawal fails closed (`SCREENING_UNAVAILABLE`) even with the flag on
(`compliance.md` section 10). Turn them on only once all of these are true:

1. The environment's worker `sanctions` loop is green and the list is loaded: `select address_count, evm_count,
   checked_at from sanctions_list_state;` shows at least 1,000 addresses and a `checked_at` within the hour, and one
   address from the stored list screens `blocked` on staging.
2. Staging checklist (below) item 5 passed: a transfer to an external address works for `base:usdc`.
3. The founder has approved.

Then set the flag. Read first: run `pnpm config:show` and copy the current `feature_flags` value into `flags.json`, then
change only `withdrawalsEnabled` to `true`. Every key is required, and writing stale values would silently undo a
kill switch (`payoutsPaused`, `sendsPaused`) that is currently set.

```sh
pnpm config:show        # copy the current feature_flags value into flags.json; change only withdrawalsEnabled
pnpm config:set feature_flags flags.json --actor "<your name>" --reason "<why>"
```

Withdrawals also need Tier 2 or higher, and each address waits `withdrawCoolingOffSeconds` (default 24 h) before it can
be used. Turn them off the same way with `withdrawalsEnabled: false`.

## 7. `sendsPaused`: the kill switch

`sendsPaused: true` refuses new send and withdraw quotes and confirms (`SENDS_PAUSED`) and defers queued
`transfer.send` jobs. Transfers already `sending` or later keep being resolved. Set it the same way as section 6, with
`"sendsPaused": true` and the other flags unchanged (read them with `pnpm config:show feature_flags`). Resume by
setting it back to `false`. Use it first whenever money may be moving wrongly; a paused job stays queued and runs on
resume.

## Before staging with OnSwitch

Phase 4 was built and tested on fakes. Before the PR is merged to a staging that uses `PROVIDERS=real`, confirm
against the real provider, with a few dollars of test USDC:

- [ ] 1. A wallet-to-wallet transfer between two OnSwitch wallets is an on-chain Base transaction that `ChainObserver` sees. If it is an internal ledger move, the recipient is never credited.
- [ ] 2. The principal comes from the sender's own Base address (the evidence rule in section 4 depends on it).
- [ ] 3. How the network fee is charged: a USDC transfer in the same transaction, or not. (The actual-fee measurement depends on it; check what the measured `actual_fee_usd` comes out as.)
- [ ] 4. The `POST /wallet/fee` request and response shape match what `estimateFee` sends and parses.
- [ ] 5. A transfer to an external address works for `base:usdc`.

Record the answers in `docs/v2/onswitch-capabilities.md`.
