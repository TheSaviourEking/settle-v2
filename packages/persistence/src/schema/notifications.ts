import { boolean, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./identity.js";

// Mirrors migrations/0038_notifications.sql, which is the source of truth (defaults, grants).
export const notificationPrefs = pgTable("notification_prefs", {
  userId: uuid("user_id").primaryKey().references(() => users.id),
  requests: boolean("requests").notNull().default(true),
  limits: boolean("limits").notNull().default(true),
  statement: boolean("statement").notNull().default(true),
  hideAmounts: boolean("hide_amounts").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});
