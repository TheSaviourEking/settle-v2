import {
  CONFIG_EDITABLE,
  CONFIG_KINDS,
  can,
  isConfigKind,
  ok,
  parseUsd,
  rejected,
  type AdjustmentView,
  type AdminPage,
  type AdminPermission,
  type AdminRole,
  type AdminSeverity,
  type AdminUserDetail,
  type AdminUserRow,
  type AuditRowView,
  type ComplianceCaseRow,
  type ComplianceCaseView,
  type ConfigHistoryRow,
  type ConfigKind,
  type ConfigView,
  type JournalEntryView,
  type JournalLegs,
  type JournalRow,
  type Outcome,
  type OverviewView,
  type PasskeyView,
  type ReconCaseRow,
  type ReconCaseView,
  type ReconRunView,
  type SearchView,
  type TeamMemberView,
} from "@settle/contracts";
import { adjustmentEntry, lagosDayStart, needsOwner, reverseEntry, type AdjustmentSpec } from "@settle/domain";
import {
  JOURNAL_TABS,
  type Adjustment,
  type AdjustmentStatus,
  type AuditCategory,
  type CaseKind,
  type Clock,
  type ConsoleCursor,
  type ConsoleJournalLine,
  type JournalTab,
  type ReconCase,
  type ReconCaseSeverity,
  type ReconCaseStatus,
  type Repos,
  type UnitOfWork,
} from "@settle/ports";
import { documentEvidence } from "../compliance/evidence.js";
import { maskContact } from "../compliance/notices.js";
import { normalizeContact } from "../identity/contact.js";
import { caseSuspenseHeld, heldRefusal, reversibleSurplus, suspenseChange } from "../recon/adjustments.js";
import { chainLines, userChain } from "../recovery/unfreeze.js";
import { actorOf, type AdminCaller } from "./auth.js";

/** The console's reads run on the admin connection. A read that audits (`case:read`) writes in its own transaction. */
export type ReadDeps = { uow: UnitOfWork; clock: Clock };

/** Page sizes and caps (Task 14). */
export const READ_LIMITS = { search: 10, page: 50, activity: 20, runs: 48, attention: 20, sessions: 20 } as const;

/**
 * A worker loop is shown stalled when its heartbeat is older than this. The worker writes a beat at most every 15 s
 * per loop, and only after a clean pass; a loop that runs every hour gets three of its intervals.
 */
export const LOOP_STALE_MS: Readonly<Record<string, number>> = {
  outbox: 120_000,
  poll: 120_000,
  payouts: 120_000,
  transfers: 120_000,
  recon: 300_000,
  kyc: 300_000,
  statements: 120_000,
  monitors: 2_700_000,
  sanctions: 10_800_000,
  retention: 10_800_000,
};

/** The code-request limits a lockout is (identity/codes.ts, identity/stepUp.ts): 3 per 15 minutes. */
const CODE_LIMIT = { count: 3, windowMs: 15 * 60_000 } as const;

/** What each view offers, before the viewer's role filters it (the web shows a button only for these). */
const VIEW_ACTIONS = {
  overview: ["recon.escalate", "recon.resolve", "adjustments.approve"],
  search: [],
  users: ["users.freeze"],
  user: ["notes.add", "codes.unlock", "wallet.reprovision", "users.freeze", "users.unfreeze", "pii.reveal", "contacts.confirm"],
  journal: ["adjustments.propose"],
  runs: ["recon.escalate", "recon.resolve"],
  reconCases: ["recon.escalate", "recon.resolve", "adjustments.propose"],
  adjustments: ["adjustments.propose", "adjustments.approve"],
  cases: ["cases.decide"],
  audit: [],
  team: ["team.manage"],
  passkeys: ["passkeys.own"],
  config: ["config.fees", "config.flags", "config.kill", "team.manage"],
} as const satisfies Record<string, readonly AdminPermission[]>;

const actionsOf = (role: AdminRole, perms: readonly AdminPermission[]): AdminPermission[] => perms.filter((p) => can(role, p));

/**
 * What a user's page offers in their state (D21): freeze or unfreeze (and the Owner's confirm contacts) by whether
 * they are frozen, unlock only during a lockout, and resend provisioning only while the wallet is not ready.
 */
function userActions(s: { frozen: boolean; lockedOut: boolean; walletReady: boolean }): AdminPermission[] {
  const out: AdminPermission[] = ["notes.add", "pii.reveal"];
  if (s.lockedOut) out.push("codes.unlock");
  if (!s.walletReady) out.push("wallet.reprovision");
  out.push(...(s.frozen ? (["users.unfreeze", "contacts.confirm"] as const) : (["users.freeze"] as const)));
  return out;
}

/**
 * What an open case offers by its kind: every one can be decided; a `not_me` case is cleared by unfreezing (or the
 * Owner's confirm contacts) and a person calls the old contacts; a document check is decided after calling them.
 */
const CASE_ACTIONS: Record<CaseKind, readonly AdminPermission[]> = {
  not_me: ["cases.decide", "users.unfreeze", "contacts.confirm", "pii.reveal"],
  document_review: ["cases.decide", "pii.reveal"],
  id_review: ["cases.decide"],
  person_screen: ["cases.decide"],
  receive_over_threshold: ["cases.decide"],
};

const forbidden = <T>(): Outcome<T> => rejected("ADMIN_FORBIDDEN", "Your role can't do that.");
const notFound = <T>(what: string): Outcome<T> => rejected("NOT_FOUND", `No such ${what}.`);
const invalid = <T>(message: string): Outcome<T> => rejected("VALIDATION", message);

/** Every read needs `view` (the audit, `audit.read`), checked here as well as by the route (D16). */
const gate = (a: AdminCaller, perm: AdminPermission = "view"): Outcome<never> | null => (can(a.role, perm) ? null : forbidden());

const iso = (d: Date): string => d.toISOString();
const isoOrNull = (d: Date | null): string | null => (d === null ? null : d.toISOString());
const str = (v: bigint | null): string | null => (v === null ? null : v.toString());

// ---- cursors ----------------------------------------------------------------------------------------
// Opaque to the console: base64url of `{at}|{id}`.

export const encodeCursor = (c: ConsoleCursor): string => Buffer.from(`${c.at.toISOString()}|${c.id}`, "utf8").toString("base64url");

/** Undefined for no cursor, null for one that is not ours. */
export function decodeCursor(raw: string | undefined): ConsoleCursor | undefined | null {
  if (raw === undefined || raw === "") return undefined;
  const [at, id, ...rest] = Buffer.from(raw, "base64url").toString("utf8").split("|");
  if (at === undefined || id === undefined || rest.length > 0 || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? null : { at: d, id };
}

const page = <T, R>(actions: AdminPermission[], rows: R[], limit: number, map: (r: R) => T, cursorOf: (r: R) => ConsoleCursor): AdminPage<T> => {
  const last = rows.length === limit ? rows[rows.length - 1] : undefined;
  return { actions, items: rows.map(map), nextCursor: last === undefined ? null : encodeCursor(cursorOf(last)) };
};

// ---- names --------------------------------------------------------------------------------------------

/** Admin names by id, for the actors the views show. Admins are never deleted. */
async function adminNames(r: Repos): Promise<Map<string, { name: string; role: AdminRole }>> {
  return new Map((await r.admin.listAdmins()).map((x) => [x.id, { name: x.name, role: x.role }]));
}

/** Who a recon event, decision or config version names: an admin by id (or `admin:{id}`), the worker, or the system. */
function whoOf(actor: string | null, admins: Map<string, { name: string }>): string | null {
  if (actor === null) return null;
  if (actor === "recon") return "Reconciliation";
  if (actor === "system") return "System";
  const id = actor.startsWith("admin:") ? actor.slice("admin:".length) : actor;
  return admins.get(id)?.name ?? actor;
}

// ---- journal ------------------------------------------------------------------------------------------

const JOURNAL_LABELS: Record<ConsoleJournalLine["kind"], string> = {
  deposit: "Money in",
  adjustment: "Adjustment",
  opening_balance: "Opening balance",
  payout_reserve: "Cash-out reserved",
  payout_release: "Cash-out released",
  payout_sent: "Cash-out sent",
  payout_late_sent: "Cash-out sent late",
  payout_complete: "Cash-out completed",
  network_cost: "Network fee",
  transfer_reserve: "Send reserved",
  transfer_release: "Send released",
  transfer_sent: "Send sent",
  transfer_complete: "Send completed",
};

const unique = (xs: string[]): string[] => [...new Set(xs)];

/** Every account the postings debit and credit (positive is a debit), each once, in posting order. */
export const legsOf = (postings: ReadonlyArray<{ accountKey: string; amount: bigint }>): JournalLegs => ({
  debits: unique(postings.filter((p) => p.amount > 0n).map((p) => p.accountKey)),
  credits: unique(postings.filter((p) => p.amount < 0n).map((p) => p.accountKey)),
});

const journalRow = (l: ConsoleJournalLine): JournalRow => ({
  entryId: l.entryId,
  at: iso(l.at),
  kind: l.kind,
  label: JOURNAL_LABELS[l.kind],
  amount: l.postings.reduce((s, p) => (p.amount > 0n ? s + p.amount : s), 0n).toString(),
  legs: legsOf(l.postings),
  serial: l.serial,
  userName: l.userName,
  providerRef: l.providerRef,
});

// ---- the overview ---------------------------------------------------------------------------------------

/** `GET /v1/overview`. "Today" starts at Lagos midnight (`lagosDayStart`). */
export async function readOverview(deps: ReadDeps, a: AdminCaller): Promise<Outcome<OverviewView>> {
  const g = gate(a);
  if (g) return g;
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    const risk = (await r.config.effective("risk_settings", now)).value;
    const o = await r.console.overview(lagosDayStart(now));
    const held = await r.recon.lastHeld();
    const summary = await r.console.reconSummary();
    const beats = await r.ops.heartbeats();
    const attention = await r.console.attention(new Date(now.getTime() - risk.reconStuckSeconds * 1000), READ_LIMITS.attention);
    const oldest = (s: ReconCaseSeverity): string | null => isoOrNull(summary[s].oldest);
    return ok({
      actions: actionsOf(a.role, VIEW_ACTIONS.overview),
      users: { total: o.usersTotal, today: o.usersToday },
      moneyInToday: o.moneyIn.toString(),
      cashedOutToday: o.cashedOut.toString(),
      feesToday: o.fees.toString(),
      assetConversion: o.assetConversion.toString(),
      held: held && { ledger: str(held.ledgerTotal), chain: str(held.chainTotal), asOf: iso(held.finishedAt), runLabel: held.label, walletsUnchecked: held.walletsUnchecked },
      recon: {
        critical: summary.critical.count,
        warn: summary.warn.count,
        info: summary.info.count,
        oldest: { critical: oldest("critical"), warn: oldest("warn"), info: oldest("info") } satisfies Record<AdminSeverity, string | null>,
      },
      loops: Object.entries(LOOP_STALE_MS).map(([name, maxAge]) => {
        const at = beats[name];
        return { name, ok: at !== undefined && now.getTime() - at.getTime() <= maxAge, lastAt: at === undefined ? null : iso(at) };
      }),
      attention: attention.map((x) => ({ kind: x.kind, ref: x.ref, userName: x.userName, amount: str(x.amount), since: iso(x.since) })),
    });
  });
}

// ---- search and users -----------------------------------------------------------------------------------

const emptySearch = (actions: AdminPermission[]): SearchView => ({ actions, users: [], receipts: [], payouts: [], transfers: [], deposits: [] });

/**
 * A phone as staff type it, in E.164: `+234…` as is, a Nigerian local number (`0801 111 2222`) or one without its
 * plus (`2348011112222`) with the country code. Null when it is no phone number.
 */
function phoneOf(q: string): string | null {
  const p = q.replace(/[\s().-]/g, "");
  if (/^\+\d{8,15}$/.test(p)) return p;
  if (/^0[789]\d{9}$/.test(p)) return `+234${p.slice(1)}`;
  if (/^234[789]\d{9}$/.test(p)) return `+${p}`;
  return null;
}

/** An exact email or phone as typed, normalised (`normalizeContact`); null when `q` is neither. */
function contactOf(q: string): { kind: "email" | "phone"; value: string } | null {
  const phone = q.includes("@") ? null : phoneOf(q);
  if (!q.includes("@") && phone === null) return null;
  const n = normalizeContact(phone === null ? { kind: "email", value: q } : { kind: "phone", value: phone });
  return n.kind === "ok" ? n.value : null;
}

/**
 * `GET /v1/search?q=`: users by username or display-name prefix; receipts, payouts and sends by serial; a payout by
 * id; a send by provider reference; deposits by transaction hash. An exact email or phone finds the user only: the
 * contact is matched, never returned, and nothing else is searched with it. At most 10 of each.
 */
export async function readSearch(deps: ReadDeps, a: AdminCaller, raw: string): Promise<Outcome<SearchView>> {
  const g = gate(a);
  if (g) return g;
  const q = raw.trim().slice(0, 200);
  const actions = actionsOf(a.role, VIEW_ACTIONS.search);
  if (q === "") return ok(emptySearch(actions));
  const n = READ_LIMITS.search;
  return deps.uow.run(async (r) => {
    const contact = contactOf(q);
    if (contact) {
      const u = await r.console.userByContact(contact);
      return ok({ ...emptySearch(actions), users: u ? [{ username: u.username, name: u.displayName, status: u.frozen ? "frozen" : "active" }] : [] });
    }
    const users = await r.console.usersByPrefix(q, n);
    const found = await r.console.findBySerialOrRef(q, n);
    return ok({
      actions,
      users: users.map((u) => ({ username: u.username, name: u.displayName, status: u.frozen ? "frozen" : "active" })),
      receipts: found.receipts.map((x) => ({ serial: x.serial, userName: x.userName, amount: x.amount.toString(), at: iso(x.at) })),
      payouts: found.payouts.map((x) => ({ id: x.id, serial: x.serial, userName: x.userName, amount: x.amount.toString(), state: x.state, at: iso(x.at) })),
      transfers: found.transfers.map((x) => ({ id: x.id, serial: x.serial, userName: x.userName, amount: x.amount.toString(), state: x.state, providerRef: x.providerRef, at: iso(x.at) })),
      deposits: found.deposits.map((x) => ({ id: x.id, chain: x.chain, txHash: x.txHash, userName: x.userName, amount: str(x.amount), status: x.status, at: iso(x.at) })),
    });
  });
}

/** `GET /v1/users?q=&status=&cursor=`: newest first, 50 a page; the balance is available plus reserved. */
export async function readUsers(deps: ReadDeps, a: AdminCaller, f: { q?: string; status?: string; cursor?: string }): Promise<Outcome<AdminPage<AdminUserRow>>> {
  const g = gate(a);
  if (g) return g;
  if (f.status !== undefined && f.status !== "" && f.status !== "active" && f.status !== "frozen") return invalid("Status is active or frozen.");
  const before = decodeCursor(f.cursor);
  if (before === null) return invalid("That page link is not valid.");
  const q = f.q?.trim().slice(0, 100);
  const status = f.status === "active" || f.status === "frozen" ? f.status : undefined;
  const rows = await deps.uow.run((r) => r.console.listUsers({ ...(q ? { q } : {}), ...(status ? { status } : {}), ...(before ? { before } : {}), limit: READ_LIMITS.page }));
  return ok(
    page(
      actionsOf(a.role, VIEW_ACTIONS.users),
      rows,
      READ_LIMITS.page,
      (u): AdminUserRow => ({ username: u.username, name: u.displayName, status: u.frozen ? "frozen" : "active", tier: u.tier, balance: u.balance.toString(), joinedAt: iso(u.createdAt) }),
      (u) => ({ at: u.createdAt, id: u.id }),
    ),
  );
}

/**
 * `GET /v1/users/:username`. Contacts masked, bank accounts by last four, identity as yes or no: never a full contact,
 * account number, BVN or NIN. The contacts are read only to mask them and to name their code-request buckets.
 */
export async function readUser(deps: ReadDeps, a: AdminCaller, username: string): Promise<Outcome<AdminUserDetail>> {
  const g = gate(a);
  if (g) return g;
  const now = deps.clock.now();
  return deps.uow.run(async (r): Promise<Outcome<AdminUserDetail>> => {
    const u = await r.console.userByUsername(username);
    if (!u) return notFound("user");
    const contacts = await r.accounts.contactsOf(u.id);
    // The sign-in and step-up code buckets, and each live recovery's (recovery/attempt.ts: 3 per 15 minutes).
    const buckets = [...contacts.map((c) => `code:contact:${c.kind}:${c.value}`), `stepup:user:${u.id}`, ...(await r.console.recoveryCodeBuckets(u.id, now))];
    const counts = await r.console.rateCounts(buckets, new Date(now.getTime() - CODE_LIMIT.windowMs));
    const b = await r.console.userBalance(u.id);
    const activity = await r.console.journal({ userId: u.id, limit: READ_LIMITS.activity });
    const admins = await adminNames(r);
    const kyc = await r.compliance.kycStatus(u.id);
    const ids = await r.console.verifiedIds(u.id);
    const cases = await r.console.complianceCases({ status: "open", userId: u.id, limit: READ_LIMITS.page });
    const lockedOut = Object.values(counts).some((n) => n >= CODE_LIMIT.count);
    return ok({
      actions: actionsOf(a.role, userActions({ frozen: u.frozenAt !== null, lockedOut, walletReady: u.walletStatus === "ready" })),
      profile: {
        username: u.username,
        name: u.displayName,
        tier: u.tier,
        joinedAt: iso(u.createdAt),
        status: u.frozenAt ? "frozen" : "active",
        walletStatus: u.walletStatus,
        frozenAt: isoOrNull(u.frozenAt),
        moneyOutLockedUntil: isoOrNull(u.moneyOutLockedUntil),
      },
      balance: {
        available: b.available.toString(),
        reserved: b.reserved.toString(),
        received: b.received.toString(),
        transfersIn: b.transfersIn.toString(),
        transfersOut: b.transfersOut.toString(),
        cashOuts: b.cashOuts.toString(),
        fees: b.fees.toString(),
        refunds: b.refunds.toString(),
        adjustments: b.adjustments.toString(),
      },
      activity: activity.map(journalRow),
      contacts: contacts.map((c) => ({ kind: c.kind, masked: maskContact(c) })),
      bankAccounts: (await r.console.bankAccounts(u.id)).map((x) => ({ id: x.id, bankCode: x.bankCode, accountName: x.accountName, masked: `···${x.last4}`, verified: x.verified })),
      walletAddresses: await r.console.walletAddresses(u.id),
      sessions: (await r.console.userSessions(u.id, READ_LIMITS.sessions)).map((s) => ({
        device: s.userAgent.slice(0, 120),
        startedAt: iso(s.createdAt),
        expiresAt: iso(s.expiresAt),
        revoked: s.revokedAt !== null,
      })),
      codeLockout: lockedOut,
      notes: (await r.admin.notesOf(u.id)).map((n) => ({ id: n.id, at: iso(n.createdAt), admin: admins.get(n.adminId)?.name ?? n.adminId, text: n.text })),
      identity: { tier: u.tier, ninVerified: ids.nin, bvnVerified: ids.bvn, addressOnFile: kyc.hasAddress },
      openCases: cases.map((c) => ({ id: c.id, kind: c.kind, openedAt: iso(c.openedAt) })),
      openDiscrepancies: (await r.console.openReconCasesOf(u.id)).map((c) => ({ serial: c.serial, kind: c.kind, severity: c.severity, status: c.status, amount: c.amount.toString() })),
    });
  });
}

// ---- the journal ------------------------------------------------------------------------------------------

const isTab = (s: string): s is JournalTab => (JOURNAL_TABS as readonly string[]).includes(s);

const dateParam = (s: string | undefined): Date | undefined | null => {
  if (s === undefined || s === "") return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** `GET /v1/journal?kind=&from=&to=&cursor=`: newest first, 50 a page. `kind` is one of the type tabs. */
export async function readJournal(deps: ReadDeps, a: AdminCaller, f: { tab?: string; from?: string; to?: string; cursor?: string }): Promise<Outcome<AdminPage<JournalRow>>> {
  const g = gate(a);
  if (g) return g;
  if (f.tab !== undefined && f.tab !== "" && !isTab(f.tab)) return invalid(`Kind is one of ${JOURNAL_TABS.join(", ")}.`);
  const from = dateParam(f.from);
  const to = dateParam(f.to);
  const before = decodeCursor(f.cursor);
  if (from === null || to === null) return invalid("Dates are ISO dates.");
  if (before === null) return invalid("That page link is not valid.");
  const tab = f.tab !== undefined && isTab(f.tab) ? f.tab : undefined;
  const rows = await deps.uow.run((r) =>
    r.console.journal({ ...(tab ? { tab } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(before ? { before } : {}), limit: READ_LIMITS.page }),
  );
  return ok(page(actionsOf(a.role, VIEW_ACTIONS.journal), rows, READ_LIMITS.page, journalRow, (l) => ({ at: l.at, id: l.entryId })));
}

/** `GET /v1/journal/:entryId`: every posting, the cause, and what happened to the payout, send or deposit behind it. */
export async function readJournalEntry(deps: ReadDeps, a: AdminCaller, entryId: string): Promise<Outcome<JournalEntryView>> {
  const g = gate(a);
  if (g) return g;
  return deps.uow.run(async (r): Promise<Outcome<JournalEntryView>> => {
    const l = await r.console.journalEntry(entryId);
    if (!l) return notFound("journal entry");
    const timeline = await r.console.entryTimeline(l.entryId);
    return ok({
      ...journalRow(l),
      actions: actionsOf(a.role, VIEW_ACTIONS.journal),
      postings: l.postings.map((p) => ({ accountKey: p.accountKey, debit: (p.amount > 0n ? p.amount : 0n).toString(), credit: (p.amount < 0n ? -p.amount : 0n).toString() })),
      cause: l.cause,
      timeline: timeline.map((x) => ({ at: iso(x.at), label: x.label, detail: x.detail })),
    });
  });
}

// ---- reconciliation ------------------------------------------------------------------------------------

const RECON_STATUSES: readonly ReconCaseStatus[] = ["open", "escalated", "resolved"];
const SEVERITIES: readonly ReconCaseSeverity[] = ["critical", "warn", "info"];

const reconRow = (c: ReconCase, names: Map<string, string>): ReconCaseRow => ({
  serial: c.serial,
  kind: c.kind,
  subjectKey: c.subjectKey,
  userName: c.userId === null ? null : (names.get(c.userId) ?? null),
  severity: c.severity,
  status: c.status,
  amount: c.amount.toString(),
  ledger: str(c.ledger),
  chain: str(c.chain),
  openedAt: iso(c.openedAt),
  clearedAt: isoOrNull(c.clearedAt),
});

/** `GET /v1/recon/runs`: the last 48 runs, newest first. */
export async function readReconRuns(deps: ReadDeps, a: AdminCaller): Promise<Outcome<AdminPage<ReconRunView>>> {
  const g = gate(a);
  if (g) return g;
  const runs = await deps.uow.run((r) => r.recon.recentRuns(READ_LIMITS.runs));
  return ok({
    actions: actionsOf(a.role, VIEW_ACTIONS.runs),
    nextCursor: null,
    items: runs.map((x) => ({
      id: x.id,
      label: x.label,
      trigger: x.trigger,
      status: x.status,
      requestedAt: isoOrNull(x.requestedAt),
      startedAt: isoOrNull(x.startedAt),
      finishedAt: isoOrNull(x.finishedAt),
      walletsChecked: x.walletsChecked,
      walletsUnchecked: x.walletsUnchecked,
      found: x.found,
      opened: x.opened,
      errorCode: x.errorCode,
      ledgerTotal: str(x.ledgerTotal),
      chainTotal: str(x.chainTotal),
    })),
  });
}

/** `GET /v1/recon/cases?status=&severity=&cursor=`: newest first, 50 a page. */
export async function readReconCases(deps: ReadDeps, a: AdminCaller, f: { status?: string; severity?: string; cursor?: string }): Promise<Outcome<AdminPage<ReconCaseRow>>> {
  const g = gate(a);
  if (g) return g;
  const status = RECON_STATUSES.find((s) => s === f.status);
  const severity = SEVERITIES.find((s) => s === f.severity);
  if (f.status && !status) return invalid("Status is open, escalated or resolved.");
  if (f.severity && !severity) return invalid("Severity is critical, warn or info.");
  const before = decodeCursor(f.cursor);
  if (before === null) return invalid("That page link is not valid.");
  return deps.uow.run(async (r) => {
    const cases = await r.console.reconCases({ ...(status ? { status } : {}), ...(severity ? { severity } : {}), ...(before ? { before } : {}), limit: READ_LIMITS.page });
    const names = await r.console.userNames(cases.flatMap((c) => (c.userId ? [c.userId] : [])));
    return ok(page(actionsOf(a.role, VIEW_ACTIONS.reconCases), cases, READ_LIMITS.page, (c) => reconRow(c, names), (c) => ({ at: c.openedAt, id: c.id })));
  });
}

/** `GET /v1/recon/cases/:serial`: the case and its events, oldest first. */
export async function readReconCase(deps: ReadDeps, a: AdminCaller, serial: string): Promise<Outcome<ReconCaseView>> {
  const g = gate(a);
  if (g) return g;
  return deps.uow.run(async (r): Promise<Outcome<ReconCaseView>> => {
    const c = await r.recon.caseBySerial(serial.trim().toUpperCase());
    if (!c) return notFound("discrepancy");
    const names = await r.console.userNames(c.userId ? [c.userId] : []);
    const admins = await adminNames(r);
    const events = await r.recon.caseEvents(c.id);
    const adj = c.adjustmentId ? await r.console.adjustmentSerials([c.adjustmentId]) : new Map<string, string>();
    // What the case holds in suspense, the surplus holding it, and whether reversing that surplus is a way out.
    const held = await caseSuspenseHeld(r, c);
    const suspenseHeld = held === null ? null : held.toString();
    const heldSurplus = c.kind === "wallet_surplus" ? ((await r.adjustments.heldSurplusForCase(c.id))?.serial ?? null) : null;
    const reversible = held === null ? null : ((await reversibleSurplus(r, c.id, held))?.serial ?? null);
    const open = c.status !== "resolved";
    const offered = VIEW_ACTIONS.reconCases.filter((p) => (p === "recon.escalate" ? c.status === "open" : open));
    return ok({
      ...reconRow(c, names),
      actions: actionsOf(a.role, offered),
      escalatedBy: whoOf(c.escalatedBy, admins),
      escalatedAt: isoOrNull(c.escalatedAt),
      resolvedBy: whoOf(c.resolvedBy, admins),
      resolvedAt: isoOrNull(c.resolvedAt),
      resolutionNote: c.resolutionNote,
      adjustmentSerial: c.adjustmentId ? (adj.get(c.adjustmentId) ?? null) : null,
      suspenseHeld,
      heldSurplus,
      reversibleSurplus: reversible,
      events: events.map((e) => ({ id: e.id, at: iso(e.at), who: whoOf(e.actor, admins) ?? e.actor, event: e.event, detail: e.detail })),
    });
  });
}

// ---- adjustments ------------------------------------------------------------------------------------------

const ADJUSTMENT_STATUSES: readonly AdjustmentStatus[] = ["proposed", "approved", "rejected", "cancelled"];

/** What the adjustment posts (or would post): a template's entry, or the negation of the entry it reverses (from `originals`). */
function adjustmentPostings(adj: Adjustment, originals: Map<string, Adjustment>): ReadonlyArray<{ accountKey: string; amount: bigint }> {
  if (adj.spec.template !== "reverse") return adjustmentEntry(adj.spec as AdjustmentSpec, adj.id).postings;
  const original = originals.get(adj.spec.of);
  if (!original || original.spec.template === "reverse") return [];
  return reverseEntry(adjustmentEntry(original.spec as AdjustmentSpec, original.id), adj.id).postings;
}

/**
 * `GET /v1/adjustments?status=&cursor=`: newest first, 50 a page. `actions` per row: approve (another maker's, an
 * Owner's when it needs one), or cancel (your own).
 */
export async function readAdjustments(deps: ReadDeps, a: AdminCaller, f: { status?: string; cursor?: string }): Promise<Outcome<AdminPage<AdjustmentView>>> {
  const g = gate(a);
  if (g) return g;
  const status = ADJUSTMENT_STATUSES.find((s) => s === f.status);
  if (f.status && !status) return invalid("Status is proposed, approved, rejected or cancelled.");
  const before = decodeCursor(f.cursor);
  if (before === null) return invalid("That page link is not valid.");
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    const ownerAbove = parseUsd((await r.config.effective("risk_settings", now)).value.adjustmentOwnerAboveUsd);
    const list = await r.console.adjustments({ ...(status ? { status } : {}), ...(before ? { before } : {}), limit: READ_LIMITS.page });
    const names = await r.console.userNames(list.flatMap((x) => (x.userId ? [x.userId] : [])));
    const cases = await r.console.reconCaseSerials(list.flatMap((x) => (x.reconCaseId ? [x.reconCaseId] : [])));
    const originals = await r.console.adjustmentsById(list.flatMap((x) => (x.spec.template === "reverse" ? [x.spec.of] : [])));
    const admins = await adminNames(r);
    // Why reversing an approved one would be refused by what its case holds in suspense (none for any other).
    const blocked = new Map<string, string>();
    for (const x of list) {
      if (x.status !== "approved" || x.template === "reverse" || x.reconCaseId === null) continue;
      const change = -suspenseChange(adjustmentPostings(x, originals));
      if (change === 0n) continue;
      const c = await r.recon.caseBySerial(cases.get(x.reconCaseId) ?? "");
      if (!c) continue;
      const refusal = heldRefusal(c, await r.adjustments.suspenseHeldForCase(c.id), change, x.serial);
      if (refusal?.kind === "rejected") blocked.set(x.id, refusal.message);
    }
    // The live (proposed or approved) reversal of each approved one: Reverse is not offered while there is one.
    const reversals = new Map<string, string>();
    for (const x of list) {
      if (x.status !== "approved" || x.template === "reverse") continue;
      const live = await r.adjustments.liveReversalOf(x.id);
      if (live) reversals.set(x.id, live.serial);
    }
    const view = (x: Adjustment): AdjustmentView => {
      const mine = x.proposedBy === a.adminId;
      const big = needsOwner(x.amount, ownerAbove);
      const pending = x.status === "proposed";
      const offered: AdminPermission[] = [];
      if (pending && !mine && (!big || a.role === "owner")) offered.push("adjustments.approve");
      if (pending && mine) offered.push("adjustments.propose");
      const posts = adjustmentPostings(x, originals);
      return {
        actions: actionsOf(a.role, offered),
        serial: x.serial,
        template: x.template,
        amount: x.amount.toString(),
        legs: legsOf(posts),
        postings: posts.map((p) => ({ account: p.accountKey, amount: p.amount.toString() })),
        userName: x.userId ? (names.get(x.userId) ?? null) : null,
        caseSerial: x.reconCaseId ? (cases.get(x.reconCaseId) ?? null) : null,
        reason: x.reason,
        proposedBy: whoOf(x.proposedBy, admins) ?? x.proposedBy,
        proposedAt: iso(x.proposedAt),
        status: x.status,
        // An expiry is decided by no one: it shows as the system.
        decidedBy: x.decidedBy !== null ? whoOf(x.decidedBy, admins) : x.decidedAt !== null ? "System" : null,
        decidedAt: isoOrNull(x.decidedAt),
        reverseBlocked: blocked.get(x.id) ?? null,
        liveReversal: reversals.get(x.id) ?? null,
        note: x.decisionNote,
        needsOwner: big,
        mine,
      };
    };
    return ok(page(actionsOf(a.role, VIEW_ACTIONS.adjustments), list, READ_LIMITS.page, view, (x) => ({ at: x.proposedAt, id: x.id })));
  });
}

// ---- compliance cases ------------------------------------------------------------------------------------

/** The steps a recovery is held at while its account is frozen (as `ops unfreeze` lists them). */
const HELD = ["awaiting_review"] as const;

/** `GET /v1/cases?status=&cursor=`: oldest first (a queue), 50 a page; every status when `status` is omitted. */
export async function readCases(deps: ReadDeps, a: AdminCaller, f: { status?: string; cursor?: string }): Promise<Outcome<AdminPage<ComplianceCaseRow>>> {
  const g = gate(a);
  if (g) return g;
  if (f.status && f.status !== "open" && f.status !== "closed") return invalid("Status is open or closed.");
  const status = f.status === "open" || f.status === "closed" ? f.status : undefined;
  const after = decodeCursor(f.cursor);
  if (after === null) return invalid("That page link is not valid.");
  return deps.uow.run(async (r) => {
    const cases = await r.console.complianceCases({ ...(status ? { status } : {}), ...(after ? { after } : {}), limit: READ_LIMITS.page });
    const names = await r.console.userNames(cases.map((c) => c.userId));
    return ok(
      page(
        actionsOf(a.role, VIEW_ACTIONS.cases),
        cases,
        READ_LIMITS.page,
        (c): ComplianceCaseRow => ({ id: c.id, kind: c.kind, status: c.status, userName: names.get(c.userId) ?? c.userId, subjectId: c.subjectId, openedAt: iso(c.openedAt), closedAt: isoOrNull(c.closedAt) }),
        (c) => ({ at: c.openedAt, id: c.id }),
      ),
    );
  });
}

/**
 * `GET /v1/cases/:id`: the case's facts; for a `not_me` case the chain check's lines (masked) and the held
 * recoveries; for a document check what a person deciding has to go on (masked). A read that opens sealed contact
 * changes or document evidence is audited `case:read` (CASE, subject the case) in the read's own (write) transaction,
 * as the CLI's reads are.
 */
export async function readCase(deps: ReadDeps, a: AdminCaller, id: string): Promise<Outcome<ComplianceCaseView>> {
  const g = gate(a);
  if (g) return g;
  const now = deps.clock.now();
  return deps.uow.run(async (r): Promise<Outcome<ComplianceCaseView>> => {
    const c = await r.console.complianceCase(id);
    if (!c) return notFound("case");
    const names = await r.console.userNames([c.userId]);
    const view: ComplianceCaseView = {
      actions: actionsOf(a.role, c.status === "open" ? CASE_ACTIONS[c.kind] : []),
      id: c.id,
      kind: c.kind,
      status: c.status,
      userName: names.get(c.userId) ?? c.userId,
      subjectId: c.subjectId,
      openedAt: iso(c.openedAt),
      closedAt: isoOrNull(c.closedAt),
      closedBy: c.closedBy,
      note: c.note,
    };
    let opened = false;
    if (c.kind === "not_me") {
      const chain = await userChain(r, c.userId, now);
      opened = chain.opened;
      view.chainLines = chainLines(chain.chain, now);
      view.heldRecoveries = (await r.recovery.attemptSummariesOf(c.userId, HELD)).map((h) => ({ id: h.id, since: iso(h.createdAt), route: h.route }));
    }
    if (c.kind === "document_review") {
      const lines = await documentEvidence(r, c.subjectId);
      if (lines) {
        opened = true;
        view.documentEvidence = lines;
      }
    }
    if (opened) {
      await r.compliance.audit({
        at: now,
        actor: actorOf(a.adminId),
        action: "case:read",
        subjectId: c.id,
        note: null,
        adminId: a.adminId,
        category: "CASE",
        target: c.id,
        requestId: a.requestId,
        auth: a.auth,
      });
    }
    return ok(view);
  });
}

// ---- the audit log ------------------------------------------------------------------------------------------

const CATEGORIES: readonly AuditCategory[] = ["USR", "REC", "FEE", "FLG", "TEAM", "CASE", "PII"];

/**
 * `GET /v1/audit?q=&by=&category=&cursor=` (`audit.read`): newest first, 50 a page. `by` is an admin id, or `cli` for
 * the rows no console admin wrote. A console admin's row names them and their role; a CLI row its actor; an expiry
 * the system.
 */
export async function readAudit(deps: ReadDeps, a: AdminCaller, f: { q?: string; by?: string; category?: string; cursor?: string }): Promise<Outcome<AdminPage<AuditRowView>>> {
  const g = gate(a) ?? gate(a, "audit.read");
  if (g) return g;
  if (f.category && !(CATEGORIES as readonly string[]).includes(f.category)) return invalid(`Category is one of ${CATEGORIES.join(", ")}.`);
  const before = decodeCursor(f.cursor);
  if (before === null) return invalid("That page link is not valid.");
  const q = f.q?.trim().slice(0, 100);
  const category = CATEGORIES.find((c) => c === f.category);
  const rows = await deps.uow.run((r) =>
    r.console.audit({ ...(q ? { q } : {}), ...(f.by ? { by: f.by } : {}), ...(category ? { category } : {}), ...(before ? { before } : {}), limit: READ_LIMITS.page }),
  );
  return ok(
    page(
      actionsOf(a.role, VIEW_ACTIONS.audit),
      rows,
      READ_LIMITS.page,
      (x): AuditRowView => ({
        id: x.id,
        at: iso(x.at),
        who: x.admin ? { name: x.admin.name, role: x.admin.role } : x.actor === "system" ? { system: true } : { cli: x.actor },
        action: x.action,
        target: x.target ?? x.subjectId,
        before: x.before,
        after: x.after,
        reason: x.note,
        requestId: x.requestId,
        auth: x.auth,
      }),
      (x) => ({ at: x.at, id: x.id }),
    ),
  );
}

// ---- the team ------------------------------------------------------------------------------------------------

/** `GET /v1/team`: every admin, oldest first; last seen is when one of their passkeys was last used. */
export async function readTeam(deps: ReadDeps, a: AdminCaller): Promise<Outcome<AdminPage<TeamMemberView>>> {
  const g = gate(a);
  if (g) return g;
  return deps.uow.run(async (r) => {
    const seen = await r.console.adminLastSeen();
    const items = (await r.admin.listAdmins()).map((x) => ({ id: x.id, name: x.name, email: x.email, role: x.role, status: x.status, lastSeenAt: isoOrNull(seen.get(x.id) ?? null) }));
    return ok({ actions: actionsOf(a.role, VIEW_ACTIONS.team), nextCursor: null, items });
  });
}

/** `GET /v1/passkeys`: the caller's own live passkeys, oldest first. */
export async function readPasskeys(deps: ReadDeps, a: AdminCaller): Promise<Outcome<AdminPage<PasskeyView>>> {
  const g = gate(a) ?? gate(a, "passkeys.own");
  if (g) return g;
  const keys = await deps.uow.run((r) => r.admin.passkeysOf(a.adminId));
  return ok({
    actions: actionsOf(a.role, VIEW_ACTIONS.passkeys),
    nextCursor: null,
    items: keys.map((k) => ({ id: k.id, label: k.name, createdAt: iso(k.createdAt), lastUsedAt: isoOrNull(k.lastUsedAt) })),
  });
}

// ---- config ----------------------------------------------------------------------------------------------------

/** A leaf of a config value as text (JSON for an object). */
const text = (v: unknown): string => (v !== null && typeof v === "object" ? JSON.stringify(v) : String(v as string | number | boolean | null));

/** A config value at `path`, as text (null when absent). */
function valueAt(value: unknown, path: readonly string[]): string | null {
  let v: unknown = value;
  for (const k of path) v = v !== null && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
  return v === undefined || v === null ? null : text(v);
}

/** Every leaf of a config value, by dotted path. */
function leaves(value: unknown, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) for (const [p, s] of leaves(v, prefix ? `${prefix}.${k}` : k)) out.set(p, s);
  } else if (value !== undefined) {
    out.set(prefix, text(value));
  }
  return out;
}

/**
 * `GET /v1/config`: for each key the console may change (`CONFIG_EDITABLE`), the value in effect, its version and
 * since when, and the version scheduled to take over, if any; and each kind's whole value (flags included), which a
 * console change sends back. A version is scheduled only while it is the newest: a cancel or a kill switch writes a
 * newer version effective now, and the older future one never takes effect (`ConfigRepo.pendingScheduled`).
 */
export async function readConfig(deps: ReadDeps, a: AdminCaller): Promise<Outcome<ConfigView>> {
  const g = gate(a);
  if (g) return g;
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    type KindState = { value: unknown; version: number; effectiveFrom: Date; scheduled: { value: unknown; at: Date; version: number } | null };
    const byKind = new Map<ConfigKind, KindState>();
    for (const kind of CONFIG_KINDS) {
      const current = await r.config.effective(kind, now);
      const versions = await r.console.configVersions(kind);
      const since = versions.find((v) => v.version === current.version)?.effectiveFrom ?? now;
      const next = await r.config.pendingScheduled(kind, now);
      const scheduled = next ? { value: (await r.config.atVersion(kind, next.version)).value, at: next.effectiveFrom, version: next.version } : null;
      byKind.set(kind, { value: current.value, version: current.version, effectiveFrom: since, scheduled });
    }
    const kindView = (kind: ConfigKind) => {
      const k = byKind.get(kind);
      if (!k) throw new Error(`config ${kind} was not read`);
      return { version: k.version, effectiveFrom: iso(k.effectiveFrom), value: k.value, scheduled: k.scheduled ? { version: k.scheduled.version, at: iso(k.scheduled.at), value: k.scheduled.value } : null };
    };
    const kinds = Object.fromEntries(CONFIG_KINDS.map((kind) => [kind, kindView(kind)])) as ConfigView["kinds"];
    const rows = CONFIG_EDITABLE.map((e) => {
      const k = byKind.get(e.kind);
      if (!k) throw new Error(`config ${e.kind} was not read`);
      return {
        kind: e.kind,
        path: [...e.path],
        label: e.label,
        help: e.help,
        unit: e.unit,
        perm: e.perm,
        value: valueAt(k.value, e.path) ?? "",
        version: k.version,
        effectiveFrom: iso(k.effectiveFrom),
        scheduled: k.scheduled ? { value: valueAt(k.scheduled.value, e.path) ?? "", at: iso(k.scheduled.at), version: k.scheduled.version } : null,
      };
    });
    return ok({ actions: actionsOf(a.role, VIEW_ACTIONS.config), rows, kinds });
  });
}

/** `GET /v1/config/:kind/history`: newest first, each version's changes from the one before, who made it and why. */
export async function readConfigHistory(deps: ReadDeps, a: AdminCaller, kind: string): Promise<Outcome<AdminPage<ConfigHistoryRow>>> {
  const g = gate(a);
  if (g) return g;
  if (!isConfigKind(kind)) return notFound("setting");
  return deps.uow.run(async (r) => {
    const admins = await adminNames(r);
    const items: ConfigHistoryRow[] = [];
    let prev = new Map<string, string>();
    for (const v of await r.console.configVersions(kind)) {
      const cur = leaves((await r.config.atVersion(kind, v.version)).value);
      const changes = [...new Set([...prev.keys(), ...cur.keys()])]
        .filter((p) => prev.get(p) !== cur.get(p))
        .sort()
        .map((p) => ({ path: p, before: prev.get(p) ?? null, after: cur.get(p) ?? null }));
      items.push({ version: v.version, at: iso(v.createdAt), effectiveFrom: iso(v.effectiveFrom), actor: whoOf(v.actor, admins) ?? v.actor, reason: v.reason, changes });
      prev = cur;
    }
    return ok({ actions: actionsOf(a.role, VIEW_ACTIONS.config), nextCursor: null, items: items.reverse() });
  });
}
