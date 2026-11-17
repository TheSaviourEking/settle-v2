# ADR 0002: Double-entry ledger; balances only from postings

Status: accepted (Phase 1, as built).

## Context
V1 kept a mutable balance column that code paths could set, and money races (double credit, double refund) followed. Money must be explainable from history and impossible to edit in place.

## Decision
- Tables `ledger_accounts`, `journal_entries`, `postings` and the projection `account_balances` (`packages/persistence/migrations/0001_ledger.sql`). A deferred constraint trigger requires each entry's postings to sum to zero. Every Phase 1 account is in one currency (USD), so the check is a single sum per entry; a second currency will need a per-currency sum (or conversion entries through `settle_asset_conversion`) before it is enabled. Postings can be added only by the transaction that created the entry (`journal_entries.created_txid`, `migrations/0008_entry_txid.sql`), so a balanced pair cannot be added to a committed entry. A trigger refuses UPDATE and DELETE on `journal_entries` and `postings`, and the app role has only SELECT and INSERT on them.
- `account_balances` is updated by `ledger_project_balance()` in the same transaction as the postings. No code path sets a balance.
- Every entry has a unique idempotency key derived from its cause. A deposit is `deposit:{chain}:{txHash}:{logIndex}` with the hash lowercased. Posting the same cause twice is a no-op.
- **Migrations are hand-written SQL, not drizzle-kit output.** `packages/persistence/migrations/*.sql` are the source of truth: the constraint triggers, revokes and grants cannot be expressed by a schema diff. `migrate()` (`src/migrate.ts`) applies them in name order, one transaction each, under an advisory lock, and re-applies the role hardening on every run. The Drizzle schema in `src/schema` mirrors them for typed queries and never generates them.
- Amounts are `bigint` minor units (USD micro-units, NGN kobo); floats never hold money (`packages/contracts/src/money.ts`). Ledger currency is `USD` in Phase 1.
- Entry construction and invariants live in `packages/domain/src/ledger`; the repository is `packages/persistence/src/repos/ledgerRepo.ts`.
- Holder accounts are per asset: `holder:{provider}:{providerAccountId}:{ASSET}`. Only USDC and USDT are creditable; Phase 1 enables Base + USDC.

## Consequences
- A balance can always be rebuilt from postings and audited entry by entry.
- Replays, duplicate webhooks and concurrent hints are safe by construction: the unique key makes the second credit a no-op (see the concurrency tests in `packages/application/src/deposits/deposits.test.ts` and the e2e replay step).
- Corrections are new entries, never edits.
- Cost: reads that need a balance depend on the projection staying correct, so the trigger and the append-only grants are part of the schema and are tested.
