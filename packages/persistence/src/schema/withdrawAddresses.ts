import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./identity.js";

// Mirrors migrations/0023_withdraw_addresses.sql, which is the source of truth (checks, grants, the partial
// unique index and the state trigger).
export const withdrawAddresses = pgTable(
  "withdraw_addresses",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    chain: text("chain").$type<"base">().notNull(),
    address: text("address").notNull(),
    label: text("label"),
    state: text("state").$type<"pending" | "active" | "removed">().notNull(),
    usableFrom: timestamp("usable_from", { withTimezone: true }),
    screenedAt: timestamp("screened_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [index("withdraw_addresses_user_idx").on(t.userId, t.createdAt)],
);
