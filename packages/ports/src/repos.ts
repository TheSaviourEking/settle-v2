import type { AccountKind, JournalDraft } from "@settle/contracts";

export type LedgerEntryLine = {
  entryId: string;
  kind: JournalDraft["kind"];
  /** Net effect of the entry on this account's display balance (positive increases it). */
  amount: bigint;
  createdAt: Date;
  cause: Record<string, string>;
};

export interface LedgerRepo {
  /** Creates the account if missing; throws if it exists with a different kind. */
  ensureAccount(key: string, kind: AccountKind): Promise<void>;
  /** Idempotent on `idempotencyKey`. Every posting's account must already exist. */
  post(d: JournalDraft): Promise<{ entryId: string; created: boolean }>;
  /** Display balance (positive in the account's normal side). Throws for an unknown account. */
  balance(key: string): Promise<bigint>;
  /** Most recent first. */
  entriesFor(key: string, limit: number): Promise<LedgerEntryLine[]>;
}

export interface OutboxRepo {
  /**
   * Enqueues `payload` for `topic`, in the caller's transaction: it is delivered only if that
   * transaction commits. `key` is unique per topic; a duplicate enqueue is a no-op (the first
   * payload wins). `payload` is stored as JSON: pass JSON-safe values only. bigint values must be
   * stringified by the caller; enqueue throws on a bigint rather than lose precision. Due at
   * `availableAt` (default: now, in database time).
   */
  enqueue(m: { topic: string; key: string; payload: unknown; availableAt?: Date }): Promise<void>;
}

export interface Repos {
  ledger: LedgerRepo;
  outbox: OutboxRepo;
}

/** One transaction per `run`: READ COMMITTED plus explicit locks. Rolls back if `fn` throws. */
export interface UnitOfWork {
  run<T>(fn: (r: Repos) => Promise<T>): Promise<T>;
}
