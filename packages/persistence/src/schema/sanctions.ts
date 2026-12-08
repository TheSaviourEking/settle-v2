import { integer, pgTable, smallint, text, timestamp } from "drizzle-orm/pg-core";

// Mirrors migrations/0029_sanctions_list.sql, which is the source of truth (checks and grants).
export const sanctionedAddresses = pgTable("sanctioned_addresses", {
  address: text("address").primaryKey(),
  symbols: text("symbols").array().notNull(),
  sdnUids: integer("sdn_uids").array().notNull(),
});

/** The one state row (`id = 1`). `loaded_at` and `checked_at` are only ever written from the database's now() (R7). */
export const sanctionsListState = pgTable("sanctions_list_state", {
  id: smallint("id").primaryKey(),
  lastModified: text("last_modified"),
  digest: text("digest"),
  publishDate: text("publish_date"),
  addressCount: integer("address_count").notNull(),
  evmCount: integer("evm_count").notNull(),
  loadedAt: timestamp("loaded_at", { withTimezone: true }).notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
});
