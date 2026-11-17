# ADR 0003: Outbox on Postgres, no queue service

Status: accepted (Phase 1, as built, including three rulings made during Phase 1).

## Context
State changes must reliably cause work (credit a deposit, provision a wallet, notify a user) without a second system to run. Webhooks and hooks must answer fast and never post to the ledger themselves.

## Decision
- An `outbox` table (`migrations/0002_outbox.sql`, `packages/persistence/src/outbox.ts`) is written in the same transaction as the state change. Rows are unique on `(topic, key)`; enqueue is `ON CONFLICT DO NOTHING`.
- The worker (`apps/worker/src/loops/outbox.ts`) claims with `FOR UPDATE SKIP LOCKED` and a lease. Delivery is at-least-once, so handlers are idempotent. Failures back off exponentially (capped at 15 minutes) and become `dead` after the maximum attempts.
- **`defer`:** a message that is not ready yet (a deposit still short of confirmations) is released and made due again after a delay without counting a failure. Re-enqueueing the same key would be a no-op, so `defer` updates the existing row.
- **Fencing:** `complete`, `defer` and `fail` only apply while the caller still holds the lease (`leased_by`). A worker whose lease expired cannot overwrite the new owner's outcome.
- **Hint keys by source:** hook hints are keyed `hook:{chain}:{txHash}`; poll hints `poll:{chain}:{txHash}:{blockNumber}` (`packages/application/src/deposits/recordDeposit.ts`). Keys dedupe forever, so a stale `ignored` hook hint can never block a transaction that is reorged and mined again; the poll path gives it a fresh key. Crediting stays exactly-once through the ledger key (ADR 0002).
- Hooks (`apps/api/src/routes/hooks.ts`) verify, store the raw body, enqueue a hint and return 200. Hints carry no amounts; the worker reads the chain through `ChainObserver` and credits.
- No Redis. Rate limits are in Postgres too: each limited request records a row in `rate_events` (`migrations/0003_identity.sql`), counted per bucket over a sliding window under a per-bucket advisory lock (`consumeRate` in `packages/persistence/src/repos/identityRepo.ts`), so every api process shares one count and a rejected request records nothing.

## Consequences
- One database to run, back up and reason about; enqueue is atomic with the change.
- Throughput is bounded by Postgres, which is ample for launch volumes; a queue service can replace the claim loop later behind the same repository.
- Cost: handlers must be idempotent, and a dead-letter state needs an admin view (later phase).
