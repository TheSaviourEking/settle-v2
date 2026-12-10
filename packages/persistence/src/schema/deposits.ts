import type { Asset, Chain } from "@settle/contracts";
import { bigint, boolean, customType, index, integer, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { users } from "./identity.js";
import { paymentLinks, payerIntents } from "./links.js";
import { payouts } from "./payouts.js";
import { transfers } from "./transfers.js";

/** numeric(38,0) <-> bigint, exact: the driver returns numeric as a string, never a JS Number. */
const amount = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric(38, 0)",
  toDriver: (v) => v.toString(),
  fromDriver: (v) => BigInt(v),
});

/** numeric(78,0) <-> bigint: a uint256 token amount. */
const uint256 = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric(78, 0)",
  toDriver: (v) => v.toString(),
  fromDriver: (v) => BigInt(v),
});

// Mirrors migrations/0006_deposits.sql, which is the source of truth (checks, the deferred
// journal-entry FK, the cursor trigger, grants).
export const deposits = pgTable(
  "deposits",
  {
    id: uuid("id").primaryKey(),
    chain: text("chain").$type<Chain>().notNull(),
    txHash: text("tx_hash").notNull(),
    logIndex: integer("log_index").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id),
    toAddress: text("to_address").notNull(),
    tokenContract: text("token_contract").notNull(),
    asset: text("asset").$type<Asset>(),
    rawAmount: uint256("raw_amount").notNull(),
    amount: amount("amount"),
    status: text("status").$type<"credited" | "unsupported">().notNull(),
    entryKey: text("entry_key"),
    /** The payout this deposit funds or refunds (migration 0017); null for an ordinary deposit. */
    payoutId: uuid("payout_id").references(() => payouts.id),
    /** The send this deposit credits (migration 0021); null for an ordinary deposit. */
    transferId: uuid("transfer_id").references(() => transfers.id),
    /** Paid from a Settle user's own wallet (migration 0022): never an intent's payment or a refund. */
    fromSettle: boolean("from_settle").notNull().default(false),
    /** A Settle-origin deposit no send explained was raised to a person at this time (migration 0022). */
    reviewFlaggedAt: timestamp("review_flagged_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.chain, t.txHash, t.logIndex),
    unique().on(t.id, t.userId, t.status, t.amount),
    index("deposits_user_id_idx").on(t.userId, t.createdAt),
  ],
);

export const receipts = pgTable(
  "receipts",
  {
    id: uuid("id").primaryKey(),
    serial: text("serial").notNull().unique(),
    depositId: uuid("deposit_id").notNull().unique(),
    userId: uuid("user_id").notNull().references(() => users.id),
    linkId: uuid("link_id").references(() => paymentLinks.id),
    intentId: uuid("intent_id").unique().references(() => payerIntents.id),
    payerName: text("payer_name"),
    amount: amount("amount").notNull(),
    /** The send this receipt is for (migration 0022), set once. */
    transferId: uuid("transfer_id").references(() => transfers.id),
    depositStatus: text("deposit_status").$type<"credited">().notNull().default("credited"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("receipts_user_id_idx").on(t.userId, t.createdAt, t.serial)],
);

export const chainCursors = pgTable("chain_cursors", {
  chain: text("chain").$type<Chain>().primaryKey(),
  block: bigint("block", { mode: "bigint" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
