# ADR 0012: Outgoing transfers

Status: accepted for Phase 4 (People). Covers decisions D1, D2, D4 to D7, D10 and D11 of the Phase 4 plan. Builds on
ADR 0002 (ledger), ADR 0004 (unknown outcomes), ADR 0005 (step-up) and ADR 0011 (payouts and unknown funding).

## Context

A send to another Settle user and a withdrawal to a crypto wallet are the same act: one `WalletProvider.transfer` of
Base USDC from the user's wallet to an address. Like a payout's funding transfer, it is the one call that can move
money and still answer `unknown`. Unlike a payout, there is no provider deposit window that proves absence, and
`/wallet/transfer` takes no client reference, so a provider that timed out could still execute later. The design
below ends every doubtful case in "a person decides, the reserve stays held", never in a guess.

## Decisions

### One `transfers` flow with `kind` `send` or `withdraw` (D1)

- A send's destination is the recipient's Base address; a withdrawal's is a saved external address.
- Both use one state machine (`packages/domain/src/transfers/machine.ts`), one set of ledger entries, one job and one
  poll. Only the confirm-time checks and the labels differ.
- Splitting them later is mechanical.

### The sender pays the network cost, never more than shown (D2)

- At quote time: `buffer = max(estimate x sendFeeBufferBps / 10 000, sendFeeMinUsd)`, rounded up to the cent. The user
  sees and reserves `amount + buffer`.
- At completion the actual fee is measured from the chain: the USDC transfers out of the sender's Base address in the
  same transaction, other than the principal.
- The user is charged `min(actual, buffer)`; the rest of the buffer is released. If the actual fee exceeds the buffer,
  Settle absorbs the excess (`settle:network_costs`). It is a monitored cost, fixed by raising `sendFeeBufferBps`.

### Commit before transfer; never retried (D4)

- `transfer.send` has `maxAttempts: 1`. The job advances `reserved -> sending`, stores `from_block` (the chain head)
  and **commits** before it calls `transfer`. It calls `transfer` only if its own advance won the optimistic version
  check, so a duplicate or stale job does nothing.
- A `sending` row older than `sendStaleSeconds` becomes `send_unknown`. A `transfer.send` that dies while the
  transfer is still `reserved` alerts a person once; nothing was sent.

### `send_unknown` is resolved from the chain alone (D5)

- Evidence: one confirmed (12 or more) USDC transfer of **exactly** `amount`, from the sender's own Base address to
  the destination, in a block at or after `from_block`. It moves the transfer to `sent`.
- No evidence by `created_at + sendResolveSeconds`, with the scan at head: `send_unseen`, **reserve held**.
- **A `send_unseen` or `needs_review` send is never auto-released.** The provider could still execute the transfer,
  and releasing the reserve would then credit the user twice. The poll keeps looking for late evidence on `send_unseen`
  for 7 days; only `send_unseen` plus evidence moves to `sent`.
- **`needs_review` is absorbing:** no ledger effect ever follows it. Contradictions, `principal_missing` (the sent
  transaction does not carry the principal) and evidence arriving after `failed` all go there. A person resolves it
  (the runbook, until the Phase 6 console).

### The ledger (D6)

Keys `transfer:{id}:reserve`, `:release`, `:sent`, `:complete`. Reserve moves `amount + buffer` from available to
reserved. Release (failure before any money moved) is the reverse. Sent moves the principal from reserved to the
USDC holder. Complete charges `min(actual, buffer)`, books any excess to `settle:network_costs`, credits the holder
the actual fee and returns the rest of the buffer to available. Zero-amount postings are omitted. At most one of
`release` and `sent` exists, and `complete` only follows `sent`.

### The recipient is credited once, by deposit observation (D7)

- The recipient is never credited by the send. `recordDeposit` checks whether the confirmed transfer's transaction
  hash belongs to a `sent` or `completed` send addressed to the owner. If so it links `deposits.transfer_id`
  (set-once), skips intent matching and refund linking, and writes the receipt with the send's serial and the sender's
  display name, so both sides hold the same serial.
- If the deposit is recorded before the send knows its hash (the Unknown path), the send links the existing deposit
  when the hash becomes known, and the receipt's empty payer name is filled once. In that rare late case the two
  receipts carry different serials.

### Withdraw to a crypto wallet (D10)

- Base USDC only. Needs Tier 2 or higher, the `withdrawalsEnabled` flag, a saved address, and `usable_from` (added
  plus `withdrawCoolingOffSeconds`) in the past.
- Every address is screened when added and again at each withdrawal confirm, so an address listed after it was saved
  is caught. `blocked` refuses. `unknown` refuses with a retry message and nothing is reserved.
- Adding an address needs a step-up code and sends a security email. An address belonging to a Settle user is
  refused (`ADDRESS_IS_SETTLE_USER`): send to their username instead.

### `ScreeningProvider` is a port with a fail-closed launch adapter (D11)

- `screenAddress({ chain, address })` answers `clear`, `blocked` or `unknown`.
- No real provider is chosen (spec section 16), so the launch adapter, `createUnconfiguredScreening()`, always answers
  `unknown`. With `PROVIDERS=real` withdrawals therefore fail closed, and `withdrawalsEnabled` ships off.
- The fake reads a blocked list from the fake store. The real adapter will be one package, wired in the two
  composition roots, with no change to the application layer.

## Consequences

- A stuck `send_unseen` or `needs_review` send holds the sender's money until a person decides. That is the intended
  price of never paying twice. `docs/runbooks/transfers.md` says how to decide.
- Turning withdrawals on is a deliberate two-step: a screening adapter ships, then the flag is set.
- The real wallet-to-wallet behaviour (an on-chain Base transaction, the fee mechanism, the `/wallet/fee` shape) is
  unverified against the live provider; the runbook's staging checklist lists what to confirm first.
