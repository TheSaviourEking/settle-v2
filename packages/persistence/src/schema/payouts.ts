import type { PayoutState, ProviderPayoutStatus } from "@settle/contracts";
import { customType, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { bankAccounts } from "./accounts.js";
import { users } from "./identity.js";

/** numeric(38,0) <-> bigint, exact: the driver returns numeric as a string, never a JS Number. */
const amount = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric(38, 0)",
  toDriver: (v) => v.toString(),
  fromDriver: (v) => BigInt(v),
});

// Mirrors migrations/0017_payout_quotes.sql, which is the source of truth (checks, grants,
// partial indexes, the append-only trigger on payout_events).
export const payoutQuotes = pgTable(
  "payout_quotes",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    bankAccountId: uuid("bank_account_id").notNull().references(() => bankAccounts.id),
    amountUsd: amount("amount_usd").notNull(),
    feeBps: integer("fee_bps").notNull(),
    feeUsd: amount("fee_usd").notNull(),
    providerRate: text("provider_rate").notNull(),
    effectiveRate: text("effective_rate").notNull(),
    ngnGrossKobo: amount("ngn_gross_kobo").notNull(),
    feeNgnKobo: amount("fee_ngn_kobo").notNull(),
    ngnNetKobo: amount("ngn_net_kobo").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    providerExpiresAt: timestamp("provider_expires_at", { withTimezone: true }).notNull(),
    feeVersion: integer("fee_version").notNull(),
    riskVersion: integer("risk_version").notNull(),
    limitsVersion: integer("limits_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => [index("payout_quotes_user_idx").on(t.userId, t.createdAt)],
);

export const payouts = pgTable(
  "payouts",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    serial: text("serial").notNull().unique(),
    quoteId: uuid("quote_id").notNull().unique().references(() => payoutQuotes.id),
    bankAccountId: uuid("bank_account_id").notNull().references(() => bankAccounts.id),
    bankLabel: text("bank_label").notNull(),
    amountUsd: amount("amount_usd").notNull(),
    feeUsd: amount("fee_usd").notNull(),
    feeBps: integer("fee_bps").notNull(),
    ngnNetKobo: amount("ngn_net_kobo").notNull(),
    ngnOutKobo: amount("ngn_out_kobo"),
    effectiveRate: text("effective_rate").notNull(),
    fundingMode: text("funding_mode").$type<"deposit_address" | "from_account">().notNull(),
    state: text("state").$type<PayoutState>().notNull(),
    stateVersion: integer("state_version").notNull().default(0),
    providerStatus: text("provider_status").$type<ProviderPayoutStatus>(),
    depositAddress: text("deposit_address"),
    depositAmountUsd: amount("deposit_amount_usd"),
    depositExpiresAt: timestamp("deposit_expires_at", { withTimezone: true }),
    fundingFromBlock: amount("funding_from_block"),
    transferRef: text("transfer_ref"),
    transferTxHash: text("transfer_tx_hash"),
    failureReason: text("failure_reason"),
    feeVersion: integer("fee_version").notNull(),
    riskVersion: integer("risk_version").notNull(),
    limitsVersion: integer("limits_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    initiatedAt: timestamp("initiated_at", { withTimezone: true }),
    fundedAt: timestamp("funded_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    slowNotifiedAt: timestamp("slow_notified_at", { withTimezone: true }),
    // 0019: where the late funding watch's next scan starts.
    lateScanFromBlock: amount("late_scan_from_block"),
    // 0036: when the reconciliation compared this terminal payout with the provider (once).
    reconCheckedAt: timestamp("recon_checked_at", { withTimezone: true }),
    // 0036: when the reconciliation last asked the provider and got no usable answer (the payout goes to the back).
    reconTriedAt: timestamp("recon_tried_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("payouts_user_idx").on(t.userId, t.createdAt)],
);

export const payoutEvents = pgTable(
  "payout_events",
  {
    id: uuid("id").primaryKey(),
    payoutId: uuid("payout_id").notNull().references(() => payouts.id),
    at: timestamp("at", { withTimezone: true }).notNull(),
    fromState: text("from_state").$type<PayoutState>(),
    toState: text("to_state").$type<PayoutState>().notNull(),
    event: jsonb("event").notNull(),
  },
  (t) => [index("payout_events_payout_idx").on(t.payoutId, t.at, t.id)],
);
