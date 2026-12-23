import { boolean, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { sessions, users } from "./identity.js";

// Mirrors migrations/0038_notifications.sql, which is the source of truth (defaults, grants).
export const notificationPrefs = pgTable("notification_prefs", {
  userId: uuid("user_id").primaryKey().references(() => users.id),
  requests: boolean("requests").notNull().default(true),
  limits: boolean("limits").notNull().default(true),
  statement: boolean("statement").notNull().default(true),
  hideAmounts: boolean("hide_amounts").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

// Mirrors migrations/0039_push.sql, which is the source of truth (checks, grants, the cascade).
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id),
  sessionId: uuid("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});
