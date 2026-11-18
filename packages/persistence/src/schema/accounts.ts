import { boolean, char, index, pgTable, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { users } from "./identity.js";

// Mirrors migrations/0004_accounts.sql and 0009_bank_account_encryption.sql, which are the source
// of truth (checks, grants, the public_profiles view). The number is never stored in plaintext.
export const bankAccounts = pgTable(
  "bank_accounts",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    bankCode: text("bank_code").notNull(),
    accountNumberSealed: text("account_number_sealed").notNull(),
    accountNumberBidx: text("account_number_bidx").notNull(),
    accountNumberLast4: char("account_number_last4", { length: 4 }).notNull(),
    accountName: text("account_name").notNull(),
    verified: boolean("verified").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("bank_accounts_user_id_bank_code_account_number_bidx_key").on(t.userId, t.bankCode, t.accountNumberBidx),
    index("bank_accounts_bank_code_bidx_idx").on(t.bankCode, t.accountNumberBidx),
  ],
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
