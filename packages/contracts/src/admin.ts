import type { ConfigKind } from "./config.js";

export const ADMIN_ROLES = ["owner", "operations", "support", "read_only"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const ADMIN_ROLE_LABELS: Record<AdminRole, string> = {
  owner: "Owner",
  operations: "Operations",
  support: "Support",
  read_only: "Read-only",
};

const O = "owner", OP = "operations", S = "support", R = "read_only";
type Row = { roles: readonly AdminRole[]; label: string; money?: true };

/** Who may do what (D16), in the order the console lists it. */
export const ADMIN_PERMISSIONS = {
  view: { roles: [O, OP, S, R], label: "See users, money movements and reconciliation" },
  "audit.read": { roles: [O, OP, S, R], label: "Read the audit log" },
  "notes.add": { roles: [O, OP, S], label: "Add internal notes" },
  "codes.unlock": { roles: [O, OP, S], label: "Unlock code lockouts" },
  "wallet.reprovision": { roles: [O, OP, S], label: "Send wallet provisioning again" },
  "recon.escalate": { roles: [O, OP, S], label: "Escalate discrepancies" },
  "users.freeze": { roles: [O, OP], label: "Freeze users" },
  "recon.resolve": { roles: [O, OP], label: "Resolve discrepancies" },
  "adjustments.propose": { roles: [O, OP], label: "Post ledger adjustments" },
  "adjustments.approve": { roles: [O, OP], label: "Approve ledger adjustments" },
  "config.fees": { roles: [O, OP], label: "Change fees and limits", money: true },
  "config.flags": { roles: [O, OP], label: "Change feature flags", money: true },
  "config.kill": { roles: [O, OP], label: "Use kill switches", money: true },
  "team.manage": { roles: [O], label: "Invite admins and change roles" },
  "pii.reveal": { roles: [O, OP, S], label: "Reveal personal data" },
  "cases.decide": { roles: [O, OP], label: "Decide compliance cases" },
  "users.unfreeze": { roles: [O, OP], label: "Unfreeze users" },
  "contacts.confirm": { roles: [O], label: "Confirm contacts" },
  "passkeys.own": { roles: [O, OP, S, R], label: "Manage your own passkeys" },
} as const satisfies Record<string, Row>;

export type AdminPermission = keyof typeof ADMIN_PERMISSIONS;
export const ADMIN_PERMISSION_KEYS = Object.keys(ADMIN_PERMISSIONS) as AdminPermission[];

export const can = (role: AdminRole, perm: AdminPermission): boolean => (ADMIN_PERMISSIONS[perm].roles as readonly AdminRole[]).includes(role);

/** Every write permission but the two light ones asks for a fresh passkey check (sudo) first. */
const READ_ONLY_PERMS: readonly AdminPermission[] = ["view", "audit.read", "passkeys.own", "notes.add", "recon.escalate"];
export const NEEDS_SUDO: ReadonlySet<AdminPermission> = new Set(ADMIN_PERMISSION_KEYS.filter((p) => !READ_ONLY_PERMS.includes(p)));

/** Who is acting, from the session. The sign-in middleware resolves all but `requestId`, which the request middleware adds. */
export type AdminActor = { adminId: string; role: AdminRole; name: string; sessionId: string; requestId: string; auth: string };

export type AdminMe = { id: string; name: string; email: string; role: AdminRole; permissions: AdminPermission[]; sudoUntil: string };

export type ConfigEditable = {
  kind: ConfigKind;
  path: string[];
  label: string;
  help: string;
  unit: "bps" | "usd" | "seconds";
  min: number;
  max: number;
  perm: AdminPermission;
};

const row = (kind: ConfigKind, path: string[], label: string, help: string, unit: ConfigEditable["unit"], min: number, max: number, perm: AdminPermission = "config.fees"): ConfigEditable => ({ kind, path, label, help, unit, min, max, perm });
const USD_MAX = 1_000_000;
const tierRows = (n: string): ConfigEditable[] => [
  row("limit_tiers", ["tiers", n, "dailyUsd"], `Tier ${n} daily limit`, `The most a Tier ${n} user can move out in a day.`, "usd", 0.01, USD_MAX),
  row("limit_tiers", ["tiers", n, "perTxUsd"], `Tier ${n} per-transaction limit`, `The most a Tier ${n} user can move out in one go.`, "usd", 0.01, USD_MAX),
  row("limit_tiers", ["tiers", n, "inDailyUsd"], `Tier ${n} money-in review level`, `A day's receipts above this open a case for review. Nothing is refused.`, "usd", 0.01, USD_MAX),
];

/** The settings an admin may change from the console. Everything else is changed by the owner on the server. */
export const CONFIG_EDITABLE: readonly ConfigEditable[] = [
  row("fee_schedule", ["cashoutFeeBps"], "Cash-out fee", "Taken from the amount cashed out. Shown to users as an amount.", "bps", 0, 500),
  row("risk_settings", ["minCashoutUsd"], "Minimum cash-out", "Smallest cash-out a user can start.", "usd", 0.01, USD_MAX),
  row("risk_settings", ["minSendUsd"], "Minimum send", "Smallest amount a user can send.", "usd", 0.01, USD_MAX),
  row("risk_settings", ["quoteTtlSeconds"], "Quote lifetime", "How long a cash-out rate holds before it is quoted again.", "seconds", 30, 86_400),
  ...tierRows("1"),
  ...tierRows("2"),
  ...tierRows("3"),
  row("risk_settings", ["reconInfoBelowUsd"], "Ignore differences below", "A reconciliation difference below this is noted and opens no case.", "usd", 0.01, USD_MAX),
  row("risk_settings", ["reconStuckSeconds"], "Report as stuck after", "A payout or send still in flight after this long is reported as stuck.", "seconds", 300, 86_400),
  row("risk_settings", ["reconPayoutFeeAllowanceUsd"], "Payout cost allowance", "The most a payout's real cost may differ from its quoted cost before it is a difference.", "usd", 0.01, USD_MAX),
  row("risk_settings", ["adjustmentOwnerAboveUsd"], "Owner approval above", "An adjustment above this needs an Owner to approve it.", "usd", 0.01, USD_MAX, "team.manage"),
  row("risk_settings", ["adjustmentMaxUsd"], "Largest adjustment", "A proposed adjustment above this is refused.", "usd", 0.01, USD_MAX, "team.manage"),
];

// ---- views ------------------------------------------------------------------------------------------
// Every amount is a decimal string. Every view carries `actions`: what the viewing admin may do here, from `can`.

export type JournalLegs = { debits: string[]; credits: string[] };

export type OverviewView = {
  actions: AdminPermission[];
  users: number;
  balances: { usersUsd: string; settleUsd: string };
  openCases: number;
  openDiscrepancies: number;
  pendingAdjustments: number;
  lastReconAt: string | null;
};

export type AdminUserRow = {
  actions: AdminPermission[];
  id: string;
  username: string | null;
  name: string | null;
  tier: 1 | 2 | 3;
  frozen: boolean;
  balanceUsd: string;
  createdAt: string;
};

export type AdminUserDetail = AdminUserRow & {
  contacts: Array<{ kind: "email" | "phone"; masked: string }>;
  reservedUsd: string;
  notes: Array<{ id: string; at: string; admin: string; text: string }>;
};

export type JournalRow = {
  actions: AdminPermission[];
  id: string;
  kind: string;
  at: string;
  amountUsd: string;
  legs: JournalLegs;
};

export type JournalEntryView = JournalRow & {
  cause: Record<string, string>;
  postings: Array<{ accountKey: string; amountUsd: string }>;
};

export type ReconRunView = {
  actions: AdminPermission[];
  id: string;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "clean" | "differences" | "failed";
  discrepancies: number;
};

export type ReconCaseEvent = { id: string; at: string; admin: string | null; kind: string; note: string | null };

export type ReconCaseView = {
  actions: AdminPermission[];
  id: string;
  kind: string;
  status: "open" | "escalated" | "resolved";
  differenceUsd: string;
  openedAt: string;
  events: ReconCaseEvent[];
};

export type AdjustmentView = {
  actions: AdminPermission[];
  id: string;
  status: "pending" | "approved" | "cancelled" | "expired";
  amountUsd: string;
  reason: string;
  proposedBy: string;
  proposedAt: string;
  decidedBy: string | null;
  needsOwner: boolean;
  legs: JournalLegs;
};

export type ComplianceCaseView = {
  actions: AdminPermission[];
  id: string;
  kind: string;
  status: string;
  userId: string;
  openedAt: string;
};

export type AuditRowView = {
  actions: AdminPermission[];
  id: string;
  at: string;
  admin: string;
  action: string;
  subject: string | null;
  note: string | null;
  requestId: string | null;
};

export type TeamMemberView = {
  actions: AdminPermission[];
  id: string;
  name: string;
  email: string;
  role: AdminRole;
  status: "invited" | "active" | "disabled";
  lastSeenAt: string | null;
};

export type PasskeyView = {
  actions: AdminPermission[];
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
};

export type ConfigHistoryRow = {
  version: number;
  at: string;
  actor: string;
  reason: string;
  effectiveFrom: string;
  value: string;
};

export type ConfigView = {
  actions: AdminPermission[];
  version: number;
  values: Array<{ kind: ConfigKind; path: string[]; label: string; help: string; unit: ConfigEditable["unit"]; value: string; perm: AdminPermission }>;
  history: ConfigHistoryRow[];
  scheduled: ConfigHistoryRow | null;
};
