import { integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import type { ConfigKind } from "@settle/contracts";

// Mirrors migrations/0014_config.sql, which is the source of truth (checks, grants, append-only trigger).
export const configVersions = pgTable(
  "config_versions",
  {
    kind: text("kind").$type<ConfigKind>().notNull(),
    version: integer("version").notNull(),
    value: jsonb("value").notNull(),
    effectiveFrom: timestamp("effective_from", { withTimezone: true }).notNull(),
    actor: text("actor").notNull(),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.version] })],
);
