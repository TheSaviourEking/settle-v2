import { customType, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (v) => Buffer.from(v),
  fromDriver: (v) => new Uint8Array(v),
});

// Mirrors migrations/0007_inbound_webhooks.sql, which is the source of truth (checks, grants).
export const inboundWebhooks = pgTable("inbound_webhooks", {
  id: uuid("id").primaryKey(),
  source: text("source").notNull(),
  raw: bytea("raw").notNull(),
  signature: text("signature"),
  bodySha256: text("body_sha256").notNull().unique(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
});
