import { boolean, index, pgTable, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { users } from "./identity.js";

// Mirrors migrations/0004_accounts.sql, which is the source of truth (checks, grants, the
// public_profiles view).
export const bankAccounts = pgTable(
  "bank_accounts",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    bankCode: text("bank_code").notNull(),
    accountNumber: text("account_number").notNull(),
    accountName: text("account_name").notNull(),
    verified: boolean("verified").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.userId, t.bankCode, t.accountNumber)],
);

export const walletAccounts = pgTable(
  "wallet_accounts",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().unique().references(() => users.id),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.provider, t.providerAccountId)],
);

export const walletAddresses = pgTable(
  "wallet_addresses",
  {
    chain: text("chain").notNull(),
    address: text("address").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id),
    providerAccountId: text("provider_account_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.chain, t.address] }), index("wallet_addresses_user_id_idx").on(t.userId)],
);
