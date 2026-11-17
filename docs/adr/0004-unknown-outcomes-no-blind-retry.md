# ADR 0004: `Unknown` outcomes and the no-blind-retry rule

Status: accepted (Phase 1, as built).

## Context
When a call that moves money times out or returns a 5xx, we do not know whether it happened. Retrying can pay twice; assuming failure can lose track of money.

## Decision
- Every external call returns `Outcome<T>` = `ok` | `rejected` | `unknown` (`packages/contracts/src/outcome.ts`). Adapters map deadlines and 5xx on money-moving calls to `unknown` with evidence, never to an exception or to `rejected`. Every call has a deadline.
- A money-moving call that returns `unknown` is never retried automatically. It goes to reconciliation or review.
- Each provider declares a manifest (`createAccountRetrySafe`, and so on). Only a call the manifest marks retry-safe may be retried. Example: `packages/application/src/wallets/provision.ts` retries an `unknown` wallet creation only when `createAccountRetrySafe` is true, otherwise it sends the account to review.
- Webhooks and hooks only create hints; they never post to the ledger (ADR 0003).
- The fakes can return `unknown` on demand, so the rule is exercised without a provider.

## Consequences
- No double payout from a retry; the cost is that some operations stall for a human or a reconciliation job instead of self-healing.
- Callers must handle three outcomes, which the type forces at compile time.
- Phase 1 has no payout calls yet; the rule is built into the port shapes now so cash-out and send inherit it.
