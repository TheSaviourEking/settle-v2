import { newId, type AccountKind, type Posting } from "@settle/contracts";
import { displayBalance, draftEntry, IdempotencyConflictError, normalSide } from "@settle/domain";
import type { LedgerEntryLine, LedgerRepo } from "@settle/ports";
import { asc, desc, eq, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { accountBalances, journalEntries, ledgerAccounts, postings } from "../schema/index.js";
import { UUID } from "./uuid.js";

export function createLedgerRepo(tx: Tx): LedgerRepo {
  async function accountKind(key: string): Promise<AccountKind> {
    const [row] = await tx.select({ kind: ledgerAccounts.kind }).from(ledgerAccounts).where(eq(ledgerAccounts.key, key));
    if (!row) throw new Error(`Unknown ledger account ${key}`);
    return row.kind;
  }

  return {
    async ensureAccount(key, kind) {
      const created = await tx
        .insert(ledgerAccounts)
        .values({ key, kind, normalSide: normalSide(kind) })
        .onConflictDoNothing({ target: ledgerAccounts.key })
        .returning({ key: ledgerAccounts.key });
      if (created.length > 0) return;
      const existing = await accountKind(key);
      if (existing !== kind) throw new Error(`Ledger account ${key} exists with kind ${existing}, not ${kind}`);
    },

    async post(d) {
      const draft = draftEntry(d);
      const inserted = await tx
        .insert(journalEntries)
        .values({ id: newId(), kind: draft.kind, idempotencyKey: draft.idempotencyKey, cause: draft.cause })
        .onConflictDoNothing({ target: journalEntries.idempotencyKey })
        .returning({ id: journalEntries.id });
      const entry = inserted[0];
      if (!entry) {
        // READ COMMITTED: ON CONFLICT waited for the competing insert to commit, and this
        // new statement's snapshot sees it.
        const [existing] = await tx
          .select({ id: journalEntries.id, kind: journalEntries.kind })
          .from(journalEntries)
          .where(eq(journalEntries.idempotencyKey, draft.idempotencyKey));
        if (!existing) throw new Error(`Journal entry ${draft.idempotencyKey} conflicted but is not visible`);
        const stored = await tx
          .select({ accountKey: postings.accountKey, amount: postings.amount })
          .from(postings)
          .where(eq(postings.entryId, existing.id));
        if (existing.kind !== draft.kind || !samePostings(stored, draft.postings)) {
          throw new IdempotencyConflictError(draft.idempotencyKey);
        }
        return { entryId: existing.id, created: false };
      }
      // Insert in account-key order so concurrent entries lock balance rows in the same order (no deadlocks).
      const lines = sortPostings(draft.postings);
      await tx.insert(postings).values(lines.map((p) => ({ entryId: entry.id, accountKey: p.accountKey, amount: p.amount })));
      return { entryId: entry.id, created: true };
    },

    async exists(key) {
      const [row] = await tx.select({ key: ledgerAccounts.key }).from(ledgerAccounts).where(eq(ledgerAccounts.key, key));
      return row !== undefined;
    },

    async entry(entryId) {
      if (!UUID.test(entryId)) return null;
      const [e] = await tx
        .select({ kind: journalEntries.kind, idempotencyKey: journalEntries.idempotencyKey, cause: journalEntries.cause })
        .from(journalEntries)
        .where(eq(journalEntries.id, entryId));
      if (!e) return null;
      const lines = await tx
        .select({ accountKey: postings.accountKey, amount: postings.amount })
        .from(postings)
        .where(eq(postings.entryId, entryId))
        .orderBy(asc(postings.accountKey), asc(postings.amount));
      return { kind: e.kind, idempotencyKey: e.idempotencyKey, cause: e.cause, postings: lines };
    },

    async balance(key) {
      const kind = await accountKind(key);
      const [row] = await tx.select({ sum: accountBalances.sum }).from(accountBalances).where(eq(accountBalances.accountKey, key));
      return displayBalance(kind, row?.sum ?? 0n);
    },

    async lockForDebit(key) {
      // A transaction-scoped advisory lock: it needs no table privilege and ends with the transaction.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ledger-debit:${key}`}, 0))`);
    },

    async entriesFor(key, limit) {
      const kind = await accountKind(key);
      const rows = await tx
        .select({
          entryId: journalEntries.id,
          kind: journalEntries.kind,
          createdAt: journalEntries.createdAt,
          cause: journalEntries.cause,
          sum: sql<string>`sum(${postings.amount})::text`,
        })
        .from(postings)
        .innerJoin(journalEntries, eq(postings.entryId, journalEntries.id))
        .where(eq(postings.accountKey, key))
        .groupBy(journalEntries.id)
        .orderBy(desc(journalEntries.createdAt), desc(journalEntries.id))
        .limit(limit);
      return rows.map(
        (r): LedgerEntryLine => ({
          entryId: r.entryId,
          kind: r.kind,
          amount: displayBalance(kind, BigInt(r.sum)),
          createdAt: r.createdAt,
          cause: r.cause,
        }),
      );
    },
  };
}

/** Deterministic order by account key (code-unit order), then amount. */
function sortPostings(ps: readonly Posting[]): Posting[] {
  return [...ps].sort((a, b) =>
    a.accountKey !== b.accountKey ? (a.accountKey < b.accountKey ? -1 : 1) : a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0,
  );
}

function samePostings(stored: readonly Posting[], draft: readonly Posting[]): boolean {
  const want = sortPostings(draft);
  const got = sortPostings(stored);
  return got.length === want.length && got.every((p, i) => p.accountKey === want[i]?.accountKey && p.amount === want[i]?.amount);
}
