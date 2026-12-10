import type { AdjustmentStatus, AdjustmentTemplate, ReconCaseEventKind, ReconCaseKind, ReconCaseSeverity, ReconCaseStatus, ReconDirection, ReconRunStatus, ReconRunTrigger } from "@settle/ports";
import { sql } from "drizzle-orm";
import { customType, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { users } from "./identity.js";
import { journalEntries } from "./ledger.js";

// Mirrors migrations/0036_recon.sql, which is the source of truth (checks, grants, the partial unique indexes, the
// status, resolved-once and adjustment guards, the append-only events and the journal guard).

/** numeric <-> bigint, exact: the driver returns numeric as a string, never a JS Number. */
const amount = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric(38, 0)",
  toDriver: (v) => v.toString(),
  fromDriver: (v) => BigInt(v),
});
/** Wide enough for raw token units (an unsupported asset's amount). */
const wide = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric(78, 0)",
  toDriver: (v) => v.toString(),
  fromDriver: (v) => BigInt(v),
});

export const reconRuns = pgTable(
  "recon_runs",
  {
    id: uuid("id").primaryKey(),
    label: text("label"),
    trigger: text("trigger").$type<ReconRunTrigger>().notNull(),
    requestedBy: uuid("requested_by"),
    requestedAt: timestamp("requested_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    status: text("status").$type<ReconRunStatus>().notNull(),
    blockNumber: amount("block_number"),
    walletsChecked: integer("wallets_checked").notNull().default(0),
    walletsUnchecked: integer("wallets_unchecked").notNull().default(0),
    found: integer("found").notNull().default(0),
    opened: integer("opened").notNull().default(0),
    errorCode: text("error_code"),
    ledgerTotal: amount("ledger_total"),
    chainTotal: amount("chain_total"),
  },
  (t) => [index("recon_runs_started_idx").on(t.startedAt, t.id)],
);

export const reconObservations = pgTable(
  "recon_observations",
  {
    runId: uuid("run_id").notNull().references(() => reconRuns.id),
    kind: text("kind").$type<ReconCaseKind>().notNull(),
    subjectKey: text("subject_key").notNull(),
    direction: text("direction").$type<ReconDirection>().notNull(),
    amount: wide("amount").notNull(),
    ledger: wide("ledger"),
    chain: wide("chain"),
    inFlight: wide("in_flight"),
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.kind, t.subjectKey] }), index("recon_observations_at_idx").on(t.at)],
);

export const adjustments = pgTable(
  "adjustments",
  {
    id: uuid("id").primaryKey(),
    serial: text("serial").notNull().unique().default(sql`('ADJ-' || nextval('adjustment_serial'))`),
    template: text("template").$type<AdjustmentTemplate>().notNull(),
    spec: jsonb("spec").$type<Record<string, string>>().notNull(),
    amount: amount("amount").notNull(),
    userId: uuid("user_id").references(() => users.id),
    reconCaseId: uuid("recon_case_id").references((): AnyPgColumn => reconCases.id),
    reversesId: uuid("reverses_id").references((): AnyPgColumn => adjustments.id),
    reason: text("reason").notNull(),
    proposedBy: uuid("proposed_by").notNull(),
    proposedAt: timestamp("proposed_at", { withTimezone: true }).notNull(),
    status: text("status").$type<AdjustmentStatus>().notNull().default("proposed"),
    decidedBy: uuid("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    entryId: uuid("entry_id").references(() => journalEntries.id),
  },
  (t) => [index("adjustments_status_idx").on(t.status, t.proposedAt, t.id)],
);

export const reconCases = pgTable(
  "recon_cases",
  {
    id: uuid("id").primaryKey(),
    serial: text("serial").notNull().unique().default(sql`('D-' || nextval('recon_case_serial'))`),
    kind: text("kind").$type<ReconCaseKind>().notNull(),
    subjectKey: text("subject_key").notNull(),
    userId: uuid("user_id").references(() => users.id),
    severity: text("severity").$type<ReconCaseSeverity>().notNull(),
    status: text("status").$type<ReconCaseStatus>().notNull().default("open"),
    amount: wide("amount").notNull(),
    ledger: wide("ledger"),
    chain: wide("chain"),
    openedRunId: uuid("opened_run_id").notNull().references(() => reconRuns.id),
    lastRunId: uuid("last_run_id").notNull().references(() => reconRuns.id),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    clearedAt: timestamp("cleared_at", { withTimezone: true }),
    escalatedBy: uuid("escalated_by"),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    resolvedBy: uuid("resolved_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolutionNote: text("resolution_note"),
    adjustmentId: uuid("adjustment_id").references((): AnyPgColumn => adjustments.id),
  },
  (t) => [index("recon_cases_status_idx").on(t.status, t.openedAt, t.id)],
);

export const reconCaseEvents = pgTable(
  "recon_case_events",
  {
    id: uuid("id").primaryKey(),
    caseId: uuid("case_id").notNull().references(() => reconCases.id),
    at: timestamp("at", { withTimezone: true }).notNull(),
    actor: text("actor").notNull(),
    event: text("event").$type<ReconCaseEventKind>().notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [index("recon_case_events_case_idx").on(t.caseId, t.at, t.id)],
);
