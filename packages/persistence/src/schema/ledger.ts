import type { AccountKind, JournalDraft, NormalSide } from "@settle/contracts";
import { bigserial, customType, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/** numeric(38,0) <-> bigint, exact: the driver returns numeric as a string, never a JS Number. */
const amount = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric(38, 0)",
  toDriver: (v) => v.toString(),
  fromDriver: (v) => BigInt(v),
});

// Mirrors migrations/0001_ledger.sql, which is the source of truth (triggers, grants).
export const ledgerAccounts = pgTable("ledger_accounts", {
  key: text("key").primaryKey(),
  kind: text("kind").$type<AccountKind>().notNull(),
  normalSide: text("normal_side").$type<NormalSide>().notNull(),
  currency: text("currency").notNull().default("USD"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const journalEntries = pgTable(
  "journal_entries",
  {
    id: uuid("id").primaryKey(),
    kind: text("kind").$type<JournalDraft["kind"]>().notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    cause: jsonb("cause").$type<Record<string, string>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // The statement loop reads one month of the journal.
  (t) => [index("journal_entries_created_at_idx").on(t.createdAt)],
);

export const postings = pgTable(
  "postings",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    entryId: uuid("entry_id").notNull().references(() => journalEntries.id),
    accountKey: text("account_key").notNull().references(() => ledgerAccounts.key),
    amount: amount("amount").notNull(),
  },
  (t) => [index("postings_entry_id_idx").on(t.entryId), index("postings_account_key_idx").on(t.accountKey, t.entryId)],
);

export const accountBalances = pgTable("account_balances", {
  accountKey: text("account_key").primaryKey().references(() => ledgerAccounts.key),
  sum: amount("sum").notNull(),
});
