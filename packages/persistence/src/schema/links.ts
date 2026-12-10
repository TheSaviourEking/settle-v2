import { customType, index, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { users } from "./identity.js";

/** numeric(38,0) <-> bigint, exact: the driver returns numeric as a string, never a JS Number. */
const amount = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric(38, 0)",
  toDriver: (v) => v.toString(),
  fromDriver: (v) => BigInt(v),
});

// Mirrors migrations/0005_links.sql, which is the source of truth (checks, grants).
export const paymentLinks = pgTable(
  "payment_links",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    slug: text("slug").notNull(),
    amount: amount("amount"),
    note: text("note"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    status: text("status").$type<"open" | "paid" | "closed">().notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** The Settle user this request is addressed to (migration 0024). */
    requestedFrom: uuid("requested_from").references(() => users.id),
    /** The requested user hid it from "For you" (migration 0024). It is still payable. */
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  },
  (t) => [unique().on(t.userId, t.slug), index("payment_links_user_id_idx").on(t.userId, t.createdAt, t.id)],
);

export const payerIntents = pgTable("payer_intents", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id),
  linkId: uuid("link_id").references(() => paymentLinks.id),
  payerName: text("payer_name").notNull(),
  note: text("note"),
  amount: amount("amount").notNull(),
  status: text("status").$type<"open" | "matched" | "expired">().notNull().default("open"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});
