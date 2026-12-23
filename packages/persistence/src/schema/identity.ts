import { boolean, index, integer, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

export type ContactKind = "email" | "phone";
export type WalletStatus = "pending" | "ready" | "needs_review";

// Mirrors migrations/0003_identity.sql, which is the source of truth (checks, grants).
export const users = pgTable("users", {
  id: uuid("id").primaryKey(),
  username: text("username").notNull().unique(),
  displayName: text("display_name").notNull(),
  tier: integer("tier").notNull().default(1),
  walletStatus: text("wallet_status").$type<WalletStatus>().notNull().default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** While in the future, no cash-out may start (migration 0016). */
  moneyOutLockedUntil: timestamp("money_out_locked_until", { withTimezone: true }),
  /** Public-profile switches (migration 0024). */
  showMemberSince: boolean("show_member_since").notNull().default(true),
  showPaymentsReceived: boolean("show_payments_received").notNull().default(true),
  /** While set, no money leaves ("It wasn't me", migration 0027). Only ops clears it. */
  frozenAt: timestamp("frozen_at", { withTimezone: true }),
  /** When the person last confirmed their contacts are still theirs (migration 0027). */
  recoveryCheckedAt: timestamp("recovery_checked_at", { withTimezone: true }),
});

export const contacts = pgTable(
  "contacts",
  {
    kind: text("kind").$type<ContactKind>().notNull(),
    value: text("value").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id),
  },
  (t) => [primaryKey({ columns: [t.kind, t.value] })],
);

export const signInCodes = pgTable(
  "sign_in_codes",
  {
    id: uuid("id").primaryKey(),
    contactKind: text("contact_kind").$type<ContactKind>().notNull(),
    contactValue: text("contact_value").notNull(),
    codeHmac: text("code_hmac").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sign_in_codes_contact_idx").on(t.contactKind, t.contactValue, t.createdAt, t.id)],
);

/** Mirrors migrations/0016_step_up.sql. */
export const stepUpCodes = pgTable(
  "step_up_codes",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    purpose: text("purpose").$type<"cash_out" | "send" | "withdraw" | "add_withdraw_address">().notNull(),
    subjectId: text("subject_id").notNull(),
    codeHmac: text("code_hmac").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("step_up_codes_subject_idx").on(t.userId, t.purpose, t.subjectId, t.createdAt, t.id)],
);

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id),
  tokenSha256: text("token_sha256").notNull().unique(),
  userAgent: text("user_agent").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  /** Migration 0040: the browser that made it, and the hash of the token in its sign-in notice (when one was sent). */
  deviceSha256: text("device_sha256"),
  notMeSha256: text("not_me_sha256").unique(),
});

/** Mirrors migrations/0040_devices.sql. */
export const userDevices = pgTable(
  "user_devices",
  {
    userId: uuid("user_id").notNull().references(() => users.id),
    deviceSha256: text("device_sha256").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
    forgottenAt: timestamp("forgotten_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.deviceSha256] })],
);

export const signupTickets = pgTable("signup_tickets", {
  tokenSha256: text("token_sha256").primaryKey(),
  contactKind: text("contact_kind").$type<ContactKind>().notNull(),
  contactValue: text("contact_value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

export const rateEvents = pgTable("rate_events", {
  bucket: text("bucket").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull(),
  refundedAt: timestamp("refunded_at", { withTimezone: true }),
});
