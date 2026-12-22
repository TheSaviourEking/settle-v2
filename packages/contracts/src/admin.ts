import type { ConfigKind, ConfigValueMap } from "./config.js";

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
  row("risk_settings", ["adjustmentOwnerAboveUsd"], "Owner approval above", "An adjustment of this amount or more needs an Owner to approve it.", "usd", 0.01, USD_MAX, "team.manage"),
  row("risk_settings", ["adjustmentMaxUsd"], "Largest adjustment", "A proposed adjustment above this is refused.", "usd", 0.01, USD_MAX, "team.manage"),
];

// ---- views ------------------------------------------------------------------------------------------
// Every amount is micro-USD as a decimal string (as on the customer API), every time an ISO string. Every view carries
// `actions`: the permissions the viewing admin holds that apply to it (from `can`); the web shows a button only when
// its permission is listed. Lists carry them once, on the page.

export type JournalLegs = { debits: string[]; credits: string[] };
export type AdminSeverity = "critical" | "warn" | "info";

/** A list and where the next page starts (null on the last page). */
export type AdminPage<T> = { actions: AdminPermission[]; items: T[]; nextCursor: string | null };

export type OverviewAttention = {
  kind: "stuck_payout" | "failed_refund_pending" | "dead_letter" | "adjustment_waiting";
  ref: string;
  userName: string | null;
  amount: string | null;
  since: string;
};

export type OverviewView = {
  actions: AdminPermission[];
  users: { total: number; today: number };
  moneyInToday: string;
  cashedOutToday: string;
  feesToday: string;
  /** The `settle:asset_conversion` balance (spec §15.4's monitored metric). */
  assetConversion: string;
  /** The latest completed or partial recon run's totals, over the wallets it checked. Null before the first run. */
  held: { ledger: string | null; chain: string | null; asOf: string; runLabel: string | null; walletsUnchecked: number } | null;
  /** Unresolved discrepancies by severity, and when the oldest of each opened. */
  recon: { critical: number; warn: number; info: number; oldest: Record<AdminSeverity, string | null> };
  loops: Array<{ name: string; ok: boolean; lastAt: string | null }>;
  attention: OverviewAttention[];
};

export type AdminUserStatus = "active" | "frozen";
export type AdminUserHit = { username: string; name: string; status: AdminUserStatus };

/** What a search found. Never the query or a contact: an exact email or phone finds the user only. */
export type SearchView = {
  actions: AdminPermission[];
  users: AdminUserHit[];
  receipts: Array<{ serial: string; userName: string; amount: string; at: string }>;
  payouts: Array<{ id: string; serial: string; userName: string; amount: string; state: string; at: string }>;
  transfers: Array<{ id: string; serial: string; userName: string; amount: string; state: string; providerRef: string | null; at: string }>;
  deposits: Array<{ id: string; chain: string; txHash: string; userName: string; amount: string | null; status: string; at: string }>;
};

export type AdminUserRow = { username: string; name: string; status: AdminUserStatus; tier: number; balance: string; joinedAt: string };

export type JournalRow = {
  entryId: string;
  at: string;
  kind: string;
  label: string;
  /** The entry's size: the sum of its debits. */
  amount: string;
  /** Every account the entry posts to. */
  legs: JournalLegs;
  serial: string | null;
  userName: string | null;
  /** `transfers.provider_ref` for a transfer entry, else null. */
  providerRef: string | null;
};

export type JournalEntryView = JournalRow & {
  actions: AdminPermission[];
  postings: Array<{ accountKey: string; debit: string; credit: string }>;
  cause: Record<string, string>;
  timeline: Array<{ at: string; label: string; detail: string }>;
};

export type AdminUserDetail = {
  actions: AdminPermission[];
  profile: {
    username: string;
    name: string;
    tier: number;
    joinedAt: string;
    status: AdminUserStatus;
    walletStatus: string;
    frozenAt: string | null;
    moneyOutLockedUntil: string | null;
  };
  /** Signed: what each kind of movement did to the person's balance (available plus reserved). */
  balance: {
    available: string;
    reserved: string;
    received: string;
    transfersIn: string;
    transfersOut: string;
    cashOuts: string;
    fees: string;
    refunds: string;
    adjustments: string;
  };
  /** The last 20 journal lines that touch the person's accounts, newest first. */
  activity: JournalRow[];
  contacts: Array<{ kind: "email" | "phone"; masked: string }>;
  bankAccounts: Array<{ id: string; bankCode: string; accountName: string; masked: string; verified: boolean }>;
  walletAddresses: Array<{ chain: string; address: string }>;
  sessions: Array<{ device: string; startedAt: string; expiresAt: string; revoked: boolean }>;
  codeLockout: boolean;
  notes: Array<{ id: string; at: string; admin: string; text: string }>;
  /** Whether each is on file: never a number. */
  identity: { tier: number; ninVerified: boolean; bvnVerified: boolean; addressOnFile: boolean };
  openCases: Array<{ id: string; kind: string; openedAt: string }>;
  openDiscrepancies: Array<{ serial: string; kind: string; severity: AdminSeverity; status: string; amount: string }>;
};

export type ReconRunView = {
  id: string;
  label: string | null;
  trigger: string;
  status: string;
  requestedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  walletsChecked: number;
  walletsUnchecked: number;
  found: number;
  opened: number;
  errorCode: string | null;
  ledgerTotal: string | null;
  chainTotal: string | null;
};

/** `who`: the admin's name, "Reconciliation" for the worker, "System" for an expiry. */
export type ReconCaseEvent = { id: string; at: string; who: string; event: string; detail: Record<string, unknown> };

export type ReconCaseRow = {
  serial: string;
  kind: string;
  subjectKey: string;
  userName: string | null;
  severity: AdminSeverity;
  status: "open" | "escalated" | "resolved";
  amount: string;
  ledger: string | null;
  chain: string | null;
  openedAt: string;
  clearedAt: string | null;
};

export type ReconCaseView = ReconCaseRow & {
  actions: AdminPermission[];
  escalatedBy: string | null;
  escalatedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  adjustmentSerial: string | null;
  /**
   * A surplus case's "In suspense for this case": the suspense postings of the approved adjustments linked to it,
   * reversals included; what can be moved to the user (micro-USD). Null for other kinds.
   */
  suspenseHeld: string | null;
  /** The approved, unreversed holder_surplus holding it: while set, no second one is proposed. */
  heldSurplus: string | null;
  /** `heldSurplus` while reversing it is a way out: the case holds exactly what it parked (no partial move). */
  reversibleSurplus: string | null;
  events: ReconCaseEvent[];
};

export type AdjustmentView = {
  actions: AdminPermission[];
  serial: string;
  template: string;
  amount: string;
  legs: JournalLegs;
  /** Each posting it makes (or would make), in micro-USD: positive is a debit, negative a credit. */
  postings: Array<{ account: string; amount: string }>;
  userName: string | null;
  caseSerial: string | null;
  reason: string;
  proposedBy: string;
  proposedAt: string;
  status: "proposed" | "approved" | "rejected" | "cancelled";
  /** The admin's name, "System" for an expiry, null while undecided. */
  decidedBy: string | null;
  /** Why proposing its reversal would be refused for its case (what the case holds in suspense), or null. */
  reverseBlocked: string | null;
  /** The serial of its live (proposed or approved) reversal, or null: an adjustment is reversed at most once. */
  liveReversal: string | null;
  decidedAt: string | null;
  note: string | null;
  needsOwner: boolean;
  mine: boolean;
};

export type ComplianceCaseRow = {
  id: string;
  kind: string;
  status: "open" | "closed";
  userName: string;
  subjectId: string;
  openedAt: string;
  closedAt: string | null;
};

export type ComplianceCaseView = ComplianceCaseRow & {
  actions: AdminPermission[];
  closedBy: string | null;
  note: string | null;
  /** `not_me` cases: the chain check's lines, contacts masked. */
  chainLines?: string[];
  /** `not_me` cases: the recoveries held at awaiting_review. */
  heldRecoveries?: Array<{ id: string; since: string; route: "identity" | "document" }>;
  /** Document checks: what a person deciding has to go on, masked (as `ops:kyc:decide` prints it). */
  documentEvidence?: string[];
};

/** A console admin; a CLI row (`{ cli: actor }`); or the system (an expiry). */
export type AuditWho = { name: string; role: AdminRole } | { cli: string } | { system: true };

export type AuditRowView = {
  id: string;
  at: string;
  who: AuditWho;
  action: string;
  target: string;
  before: string | null;
  after: string | null;
  reason: string | null;
  requestId: string | null;
  auth: string | null;
};

export type TeamMemberView = {
  id: string;
  name: string;
  email: string;
  role: AdminRole;
  status: "invited" | "active" | "disabled";
  /** When one of their passkeys was last used (sessions are deleted when they end). */
  lastSeenAt: string | null;
};

export type PasskeyView = { id: string; label: string; createdAt: string; lastUsedAt: string | null };

export type ConfigRowView = {
  kind: ConfigKind;
  path: string[];
  label: string;
  help: string;
  unit: ConfigEditable["unit"];
  perm: AdminPermission;
  value: string;
  version: number;
  effectiveFrom: string;
  scheduled: { value: string; at: string; version: number } | null;
};

/**
 * One kind as a whole: the version in effect, its whole value (a console change sends the whole value back, with the
 * key it changed), and the version still to take effect, if one is pending.
 */
export type ConfigKindView<V> = { version: number; effectiveFrom: string; value: V; scheduled: { version: number; at: string; value: V } | null };

export type ConfigView = { actions: AdminPermission[]; rows: ConfigRowView[]; kinds: { [K in ConfigKind]: ConfigKindView<ConfigValueMap[K]> } };

export type ConfigHistoryRow = {
  version: number;
  at: string;
  effectiveFrom: string;
  actor: string;
  reason: string;
  /** Each value that differs from the version before (every value for the first). */
  changes: Array<{ path: string; before: string | null; after: string | null }>;
};

/**
 * Why a surplus case with money held in suspense cannot be resolved by hand, and the way out: the api's CONFLICT
 * message and the console's note. `amount` is formatted ("$75.00"); `surplus` the holder_surplus that holds it, given
 * only while reversing it is a way out (the case holds exactly what it parked).
 */
export const heldOnResolve = (caseSerial: string, amount: string, surplus: string | null): string =>
  `${caseSerial} still holds ${amount} in suspense for this case. Move it to the user${surplus ? `, or reverse ${surplus},` : ""} before resolving.`;
