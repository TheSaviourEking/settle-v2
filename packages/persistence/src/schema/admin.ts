import type { AdminRole } from "@settle/contracts";
import type { AdminStatus, ChallengePurpose, PasskeyAttachment } from "@settle/ports";
import { bigint, customType, index, pgTable, text, timestamp, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { users } from "./identity.js";

// Mirrors migrations/0037_admin.sql, which is the source of truth (checks, grants, the append-only trigger on
// admin_notes). Tokens are stored as sha256 only.

/** bytea, read as a plain Uint8Array (never a Buffer, so values compare equal to what was written). */
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
  toDriver: (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength),
  fromDriver: (v) => new Uint8Array(v),
});

export const admins = pgTable("admins", {
  id: uuid("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  role: text("role").$type<AdminRole>().notNull(),
  status: text("status").$type<AdminStatus>().notNull(),
  invitedBy: uuid("invited_by").references((): AnyPgColumn => admins.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});

export const adminPasskeys = pgTable(
  "admin_passkeys",
  {
    id: uuid("id").primaryKey(),
    adminId: uuid("admin_id").notNull().references(() => admins.id),
    credentialId: text("credential_id").notNull().unique(),
    publicKey: bytea("public_key").notNull(),
    signCount: bigint("sign_count", { mode: "number" }).notNull().default(0),
    transports: text("transports").array().notNull().default([]),
    attachment: text("attachment").$type<PasskeyAttachment>(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [index("admin_passkeys_admin_idx").on(t.adminId, t.createdAt)],
);

export const adminSessions = pgTable("admin_sessions", {
  id: uuid("id").primaryKey(),
  adminId: uuid("admin_id").notNull().references(() => admins.id),
  tokenSha256: bytea("token_sha256").notNull().unique(),
  passkeyId: uuid("passkey_id").notNull().references(() => adminPasskeys.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
  sudoAt: timestamp("sudo_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  userAgent: text("user_agent").notNull(),
});

export const adminInvites = pgTable("admin_invites", {
  tokenSha256: bytea("token_sha256").primaryKey(),
  adminId: uuid("admin_id").notNull().references(() => admins.id),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

export const webauthnChallenges = pgTable("webauthn_challenges", {
  id: uuid("id").primaryKey(),
  purpose: text("purpose").$type<ChallengePurpose>().notNull(),
  challenge: text("challenge").notNull(),
  adminId: uuid("admin_id").references(() => admins.id),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

export const adminNotes = pgTable(
  "admin_notes",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    adminId: uuid("admin_id").notNull().references(() => admins.id),
    text: text("text").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("admin_notes_user_idx").on(t.userId, t.createdAt, t.id)],
);
