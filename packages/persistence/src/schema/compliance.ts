import { date, index, integer, pgTable, primaryKey, text, timestamp, unique, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import type { AuditCategory, CaseKind, CheckKind, CheckPurpose, CheckStatus, RecoveryAttemptStep } from "@settle/ports";
import { bankAccounts } from "./accounts.js";
import type { ContactKind } from "./identity.js";
import { users } from "./identity.js";

// Mirrors migrations/0027_compliance.sql and 0028_tier2_nin_bvn.sql, which are the source of truth (checks, grants, the partial
// unique index, the set-once and append-only triggers). Every *_sealed column is FieldCipher output.

export const usersKyc = pgTable("users_kyc", {
  userId: uuid("user_id").primaryKey().references(() => users.id),
  bvnSealed: text("bvn_sealed"),
  bvnBidx: text("bvn_bidx"),
  ninSealed: text("nin_sealed"),
  ninBidx: text("nin_bidx"),
  addressSealed: text("address_sealed"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const verifiedIds = pgTable(
  "verified_ids",
  {
    kind: text("kind").$type<"bvn" | "nin">().notNull(),
    numberBidx: text("number_bidx").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id),
    verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.numberBidx] }), unique().on(t.userId, t.kind)],
);

export const identityChecks = pgTable(
  "identity_checks",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").references(() => users.id),
    purpose: text("purpose").$type<CheckPurpose>().notNull(),
    kind: text("kind").$type<CheckKind>().notNull(),
    numberSealed: text("number_sealed"),
    numberBidx: text("number_bidx"),
    providerRef: text("provider_ref"),
    status: text("status").$type<CheckStatus>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    // 0028: a Tier 2 BVN row's NIN row, and the verdict on its confirmation. Set at insert only.
    pairCheckId: uuid("pair_check_id").references((): AnyPgColumn => identityChecks.id),
    confirmVerdict: text("confirm_verdict").$type<"match" | "partial" | "no_match">(),
  },
  (t) => [index("identity_checks_user_idx").on(t.userId, t.createdAt)],
);

export const complianceCases = pgTable(
  "compliance_cases",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    kind: text("kind").$type<CaseKind>().notNull(),
    subjectId: text("subject_id").notNull(),
    status: text("status").$type<"open" | "closed">().notNull().default("open"),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedBy: text("closed_by"),
    note: text("note"),
  },
  (t) => [index("compliance_cases_status_idx").on(t.status, t.openedAt, t.id)],
);

export const opsAudit = pgTable("ops_audit", {
  id: uuid("id").primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull(),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  subjectId: text("subject_id").notNull(),
  note: text("note"),
  // 0037 (D17): null on CLI rows, but for `category` on the rows the CLI writes through the application. The app role
  // may select only the columns above (id to note); these are the admin role's to read.
  adminId: uuid("admin_id"),
  category: text("category").$type<AuditCategory>(),
  target: text("target"),
  before: text("before"),
  after: text("after"),
  requestId: text("request_id"),
  auth: text("auth"),
});

export const recoveryAttempts = pgTable("recovery_attempts", {
  id: uuid("id").primaryKey(),
  tokenSha256: text("token_sha256").notNull().unique(),
  userId: uuid("user_id").references(() => users.id),
  bankAccountId: uuid("bank_account_id").references(() => bankAccounts.id),
  /** `{bank_code}:{blind index of the number}`, set once (migration 0030). */
  bankKey: text("bank_key"),
  step: text("step").$type<RecoveryAttemptStep>().notNull(),
  identityTries: integer("identity_tries").notNull().default(0),
  identityPassedAt: timestamp("identity_passed_at", { withTimezone: true }),
  /** When ops released a held attempt (`ops recovery:release`, `ops unfreeze --release-recovery <id>`); owner-only (migration 0031). */
  releasedAt: timestamp("released_at", { withTimezone: true }),
  /** When the recovery sweep may next try it: set after a completion threw (migration 0032). */
  sweepAfter: timestamp("sweep_after", { withTimezone: true }),
  documentCheckId: uuid("document_check_id").references(() => identityChecks.id),
  newContactKind: text("new_contact_kind").$type<ContactKind>(),
  newContactValueSealed: text("new_contact_value_sealed"),
  codeHmac: text("code_hmac"),
  codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }),
  codeAttempts: integer("code_attempts").notNull().default(0),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const contactChanges = pgTable(
  "contact_changes",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    /** Not a foreign key: attempts are purged, the change outlives them. */
    attemptId: uuid("attempt_id").notNull().unique(),
    oldContactsSealed: text("old_contacts_sealed").notNull(),
    newContactKind: text("new_contact_kind").$type<ContactKind>().notNull(),
    newContactSealed: text("new_contact_sealed").notNull(),
    newContactBidx: text("new_contact_bidx").notNull(),
    notMeTokenSha256: text("not_me_token_sha256").notNull().unique(),
    notMeExpiresAt: timestamp("not_me_expires_at", { withTimezone: true }).notNull(),
    holdUntil: timestamp("hold_until", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
  },
  (t) => [index("contact_changes_user_idx").on(t.userId, t.createdAt, t.id)],
);

export const limitNotices = pgTable(
  "limit_notices",
  {
    userId: uuid("user_id").notNull().references(() => users.id),
    lagosDay: date("lagos_day").notNull(),
    kind: text("kind").$type<"reached">().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.lagosDay] })],
);

export const receiveNotices = pgTable(
  "receive_notices",
  {
    userId: uuid("user_id").notNull().references(() => users.id),
    lagosDay: date("lagos_day").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.lagosDay] })],
);
