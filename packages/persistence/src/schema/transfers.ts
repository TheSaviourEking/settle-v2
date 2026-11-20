import type { TransferState } from "@settle/contracts";
import { sql } from "drizzle-orm";
import { customType, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./identity.js";
import { paymentLinks } from "./links.js";

/** numeric(38,0) <-> bigint, exact: the driver returns numeric as a string, never a JS Number. */
const amount = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric(38, 0)",
  toDriver: (v) => v.toString(),
  fromDriver: (v) => BigInt(v),
});

// Mirrors migrations/0021_transfers.sql, which is the source of truth (checks, grants,
// partial indexes, the append-only trigger on transfer_events).
export const transferQuotes = pgTable(
  "transfer_quotes",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    kind: text("kind").$type<"send" | "withdraw">().notNull(),
    recipientUserId: uuid("recipient_user_id").references(() => users.id),
    withdrawAddressId: uuid("withdraw_address_id"),
    toAddress: text("to_address").notNull(),
    amountUsd: amount("amount_usd").notNull(),
    bufferUsd: amount("buffer_usd").notNull(),
    estimateUsd: amount("estimate_usd").notNull(),
    linkId: uuid("link_id").references(() => paymentLinks.id),
    note: text("note"),
    riskVersion: integer("risk_version").notNull(),
    limitsVersion: integer("limits_version").notNull(),
    flagsVersion: integer("flags_version").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => [index("transfer_quotes_user_idx").on(t.userId, t.createdAt)],
);

export const transfers = pgTable(
  "transfers",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    serial: text("serial").notNull().unique(),
    quoteId: uuid("quote_id").notNull().unique().references(() => transferQuotes.id),
    kind: text("kind").$type<"send" | "withdraw">().notNull(),
    recipientUserId: uuid("recipient_user_id").references(() => users.id),
    withdrawAddressId: uuid("withdraw_address_id"),
    toAddress: text("to_address").notNull(),
    amountUsd: amount("amount_usd").notNull(),
    bufferUsd: amount("buffer_usd").notNull(),
    linkId: uuid("link_id").references(() => paymentLinks.id),
    note: text("note"),
    state: text("state").$type<TransferState>().notNull(),
    stateVersion: integer("state_version").notNull().default(0),
    fromBlock: amount("from_block"),
    txHash: text("tx_hash"),
    providerRef: text("provider_ref"),
    reportedFeeUsd: amount("reported_fee_usd"),
    actualFeeUsd: amount("actual_fee_usd"),
    failureReason: text("failure_reason"),
    reviewFlaggedAt: timestamp("review_flagged_at", { withTimezone: true }),
    /** The last block the D5 evidence scan fully read (migration 0022). */
    scanCursorBlock: amount("scan_cursor_block"),
    /** When the transfer entered send_unseen (migration 0022). */
    unseenAt: timestamp("unseen_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sendingAt: timestamp("sending_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("transfers_user_idx").on(t.userId, t.createdAt),
    // One transfer at a time pays a request (migration 0025): a failed one frees it.
    uniqueIndex("transfers_link_in_flight_idx").on(t.linkId).where(sql`${t.linkId} IS NOT NULL AND ${t.state} <> 'failed'`),
  ],
);

export const transferEvents = pgTable(
  "transfer_events",
  {
    id: uuid("id").primaryKey(),
    transferId: uuid("transfer_id").notNull().references(() => transfers.id),
    at: timestamp("at", { withTimezone: true }).notNull(),
    fromState: text("from_state").$type<TransferState>(),
    toState: text("to_state").$type<TransferState>().notNull(),
    event: jsonb("event").notNull(),
  },
  (t) => [index("transfer_events_transfer_idx").on(t.transferId, t.at, t.id)],
);
