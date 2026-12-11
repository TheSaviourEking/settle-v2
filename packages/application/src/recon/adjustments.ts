import { can, formatUsd, newId, ok, parseUsd, rejected, usd, type AccountKind, type AdminActor, type JournalDraft, type Outcome, type Usd } from "@settle/contracts";
import {
  adjustmentEntry,
  debitedUsers,
  externalFeeSweeps,
  needsOwner,
  reverseEntry,
  settleFeeWallet,
  settleLosses,
  settleSuspense,
  userAvailable,
  type AdjustmentSpec,
} from "@settle/domain";
import type { Adjustment, AdjustmentTemplate, AuditRow, Clock, ReconCase, ReconCaseEventKind, Repos, StoredAdjustmentSpec, UnitOfWork } from "@settle/ports";
import { sudoLapsed, type AdminCaller } from "../admin/auth.js";
import { checkNote } from "../compliance/notices.js";

/** A proposal this old or older can no longer be decided: the next decision marks it cancelled (`expired`). */
export const ADJUSTMENT_EXPIRY_MS = 7 * 86_400_000;

/** Adjustments run on the admin connection (`settle_admin`): the app role may only read them. */
export type AdjustmentDeps = { uow: UnitOfWork; clock: Clock };

/** What a maker proposes: a template, or the reversal of an approved adjustment (`of`: its serial or id). */
export type ProposedSpec = AdjustmentSpec | { template: "reverse"; of: string };

/**
 * The settle-side accounts a template posts to, with their kinds. They may not exist yet: approval creates them.
 * Every other account an adjustment names (a user's available balance, a holder) must already exist.
 */
const COUNTERPARTS: ReadonlyMap<string, AccountKind> = new Map<string, AccountKind>([
  [settleSuspense(), "settle_suspense"],
  [settleLosses(), "settle_losses"],
  [settleFeeWallet(), "settle_fee_wallet"],
  [externalFeeSweeps(), "external"],
]);

type AdjustmentAction = "adjustment:propose" | "adjustment:approve" | "adjustment:reject" | "adjustment:cancel";

/**
 * Who an expiry is recorded as, in its audit row and case event. An expiry is no admin's decision: the admin whose
 * decide call found it expired is named only in the audit note (and the request id), never in `admin_id`.
 */
export const ADJUSTMENT_SYSTEM_ACTOR = "system";

/** The audit row of an adjustment step (D17): the admin, the request, and what it moves (`"{template} {amount}"`). */
const auditRow = (a: AdminActor, at: Date, action: AdjustmentAction, adj: { serial: string; template: AdjustmentTemplate; amount: Usd }, note: string): AuditRow => ({
  at,
  actor: `admin:${a.adminId}`,
  action,
  subjectId: adj.serial,
  note,
  adminId: a.adminId,
  category: "REC",
  target: adj.serial,
  after: `${adj.template} ${formatUsd(adj.amount)}`,
  requestId: a.requestId,
  auth: a.auth,
});

/** The reason or decision note, through `checkNote`; a refusal as the console's code. */
function noteOf(raw: string): { note: string } | { refused: Outcome<never> } {
  const c = checkNote(raw);
  if ("note" in c) return c;
  if (c.error === "pii") return { refused: rejected("ADMIN_REASON_PII", "Name things by id: the reason must not carry a number, a date or an email address.") };
  return { refused: rejected("ADMIN_REASON_REQUIRED", "Give a reason of at most 500 characters.") };
}

const sudoAgain = (): Outcome<never> => rejected("ADMIN_SUDO_REQUIRED", "Confirm it's you with your passkey, then try again.");

/** Appends an adjustment event to the adjustment's case, when it is linked to one. */
async function caseEvent(r: Repos, adj: Adjustment, at: Date, actor: string, event: ReconCaseEventKind, detail: Record<string, unknown> = {}): Promise<void> {
  if (adj.reconCaseId === null) return;
  await r.recon.appendCaseEvent(adj.reconCaseId, { at, actor, event, detail: { adjustmentId: adj.id, serial: adj.serial, ...detail } });
}

/** The journal draft of a template spec (a reversal's comes from the stored entry). Throws `RangeError` for a malformed spec. */
function templateEntry(spec: StoredAdjustmentSpec, id: string): JournalDraft {
  if (spec.template === "reverse") throw new RangeError("a reversal has no template entry");
  return adjustmentEntry(spec, id);
}

/**
 * Why `orig` cannot be reversed (by the reversal `selfId`, when approving one), or null. Only an approved adjustment
 * with a posted entry, that is not itself a reversal and has no other live (proposed or approved) reversal. Call it
 * with `orig` held `FOR UPDATE`, so two proposals cannot both pass.
 */
async function reversalRefusal(r: Repos, orig: Adjustment, selfId: string | null): Promise<Outcome<never> | null> {
  if (orig.template === "reverse") return rejected("ADJUSTMENT_NOT_PENDING", `${orig.serial} is itself a reversal and cannot be reversed.`);
  if (orig.status !== "approved" || orig.entryId === null) return rejected("ADJUSTMENT_NOT_PENDING", `${orig.serial} is not an approved, posted adjustment.`);
  const live = await r.adjustments.liveReversalOf(orig.id);
  if (live !== null && live.id !== selfId) return rejected("ADJUSTMENT_NOT_PENDING", `${orig.serial} already has a reversal, ${live.serial}.`);
  return null;
}

/**
 * The reversal of `orig`: the negation of the postings actually stored under its entry, not a rebuild from its spec.
 * Throws when the entry is missing or is not the original's own adjustment entry.
 */
async function reversalOf(r: Repos, orig: Adjustment, reversalId: string): Promise<JournalDraft> {
  const stored = orig.entryId === null ? null : await r.ledger.entry(orig.entryId);
  if (!stored || stored.kind !== "adjustment" || stored.idempotencyKey !== `adjustment:${orig.id}`) {
    throw new Error(`adjustment ${orig.id}'s entry ${orig.entryId ?? "none"} is not its own adjustment entry`);
  }
  return reverseEntry(stored, reversalId);
}

/** What the entry takes out of `settle:suspense` (its debit there), 0 when none. */
const suspenseDebit = (d: JournalDraft): bigint => d.postings.reduce((n, p) => (p.accountKey === settleSuspense() && p.amount > 0n ? n + p.amount : n), 0n);

/** What the entry changes in `settle:suspense`: positive puts money in (a credit there), negative takes it out. */
export const suspenseChange = (postings: ReadonlyArray<{ accountKey: string; amount: bigint }>): bigint =>
  postings.reduce((n, p) => (p.accountKey === settleSuspense() ? n - p.amount : n), 0n);

/**
 * What the entry takes out of `settle:fee_wallet` and each `holder:{key}` (debit-normal: a net credit), in lock order:
 * the fee wallet first, then holders by key.
 */
function assetDebits(d: JournalDraft): Array<{ key: string; amount: bigint }> {
  const net = new Map<string, bigint>();
  for (const p of d.postings) {
    if (p.accountKey === settleFeeWallet() || p.accountKey.startsWith("holder:")) net.set(p.accountKey, (net.get(p.accountKey) ?? 0n) + p.amount);
  }
  const out = [...net].filter(([, sum]) => sum < 0n).map(([key, sum]) => ({ key, amount: -sum }));
  const rank = (k: string): number => (k === settleFeeWallet() ? 0 : 1);
  return out.sort((a, b) => rank(a.key) - rank(b.key) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** What `settle:suspense` holds now: 0 before the first surplus creates it. */
const suspenseHeld = async (r: Repos): Promise<bigint> => ((await r.ledger.exists(settleSuspense())) ? r.ledger.balance(settleSuspense()) : 0n);

const suspenseShort = (amount: bigint): Outcome<never> =>
  rejected("ADJUSTMENT_INSUFFICIENT", `Suspense holds less than ${formatUsd(usd(amount))}: an adjustment never takes it below zero.`);

/** The templates that move money into or out of suspense: each belongs to one `wallet_surplus` case. */
const SUSPENSE_TEMPLATES: ReadonlySet<string> = new Set(["holder_surplus", "suspense_to_user"]);

const notOnSurplusCase = (template: string): Outcome<never> =>
  rejected("VALIDATION", `A ${template} adjustment is proposed from a wallet surplus case, linked to it.`);

/**
 * A surplus case's "in suspense for this case" (held): the sum of the suspense postings of the approved adjustments
 * linked to it, reversals included. Null for any other kind of case.
 */
export async function caseSuspenseHeld(r: Repos, c: { id: string; kind: string }): Promise<bigint | null> {
  if (c.kind !== "wallet_surplus") return null;
  return r.adjustments.suspenseHeldForCase(c.id);
}

/**
 * The case's held surplus when reversing it is the way out: only while the case holds exactly what it parked (after a
 * partial move, the reversal would take other cases' money out of suspense and is refused).
 */
export async function reversibleSurplus(r: Repos, caseId: string, held: bigint): Promise<Adjustment | null> {
  const surplus = await r.adjustments.heldSurplusForCase(caseId);
  return surplus && surplus.amount === held ? surplus : null;
}

/** Why a second surplus may not be held for the case: it already holds `held` (CONFLICT). */
async function secondSurplus(r: Repos, c: ReconCase, held: Adjustment): Promise<Outcome<never>> {
  const reversible = await reversibleSurplus(r, c.id, await r.adjustments.suspenseHeldForCase(c.id));
  return rejected("CONFLICT", `${c.serial} already holds a surplus in suspense, ${held.serial}. Move it to the user${reversible ? `, or reverse ${held.serial},` : ""} first.`);
}

/**
 * Why an adjustment that changes what case `c` holds in suspense by `change` (and, for a reversal, reverses `of`) is
 * refused, or null:
 * - a resolved case holds what it held when it resolved, and cannot reopen (the database refuses it): CONFLICT;
 * - a case never gives out more than it holds: a reversal is CONFLICT (it would take other cases' money out of
 *   suspense), a move `ADJUSTMENT_INSUFFICIENT`.
 * Call it with `c` held `FOR UPDATE`.
 */
export function heldRefusal(c: { serial: string; status: string }, held: bigint, change: bigint, of: string | null): Outcome<never> | null {
  if (change === 0n) return null;
  const what = of === null ? "This adjustment" : `Reversing ${of}`;
  if (c.status === "resolved") {
    return rejected("CONFLICT", `${what} would ${change > 0n ? "put money back in" : "take money out of"} suspense for ${c.serial}, which is resolved and cannot reopen. Nothing was changed.`);
  }
  if (held + change >= 0n) return null;
  if (of !== null) {
    return rejected("CONFLICT", `${what} would take ${formatUsd(usd(-change))} out of suspense, but ${c.serial} holds only ${formatUsd(usd(held))} there: the rest is other cases' money. Nothing was changed.`);
  }
  return rejected("ADJUSTMENT_INSUFFICIENT", `${c.serial} holds only ${formatUsd(usd(held))} in suspense: an adjustment never takes more than its case holds.`);
}

const WALLET_CASES: ReadonlySet<string> = new Set(["wallet_shortfall", "wallet_surplus"]);

/**
 * Why a `holder_surplus` or `holder_loss` does not fit its wallet case, or null: it must name the case's own holder
 * (`VALIDATION`) and move no more than the case's amount (`ADJUSTMENT_TOO_LARGE`). The case's amount is its latest
 * run's difference, so it is what is still open: a surplus case holds one surplus at a time, and any other case
 * resolves with its first approved adjustment.
 */
function walletCaseRefusal(c: ReconCase, spec: StoredAdjustmentSpec): Outcome<never> | null {
  if (!WALLET_CASES.has(c.kind) || (spec.template !== "holder_surplus" && spec.template !== "holder_loss")) return null;
  if (spec.holderKey !== c.subjectKey) return rejected("VALIDATION", `${c.serial} is about ${c.subjectKey}: a ${spec.template} linked to it names that holder.`);
  if (spec.amount > c.amount) {
    return rejected("ADJUSTMENT_TOO_LARGE", `${c.serial} is a difference of ${formatUsd(usd(c.amount))}: a ${spec.template} linked to it moves at most that.`);
  }
  return null;
}

/** The original of a reversal, held `FOR UPDATE`. */
async function lockedOriginal(r: Repos, idOrSerial: string): Promise<Adjustment | null> {
  const seen = await r.adjustments.get(idOrSerial);
  return seen ? r.adjustments.forUpdate(seen.serial) : null;
}

/**
 * The maker's step (D9): records a `proposed` adjustment. Needs `adjustments.propose` (the session's role), a sudo
 * session (`ADMIN_SUDO_REQUIRED`), a reason
 * that passes `checkNote`, an amount within `adjustmentMaxUsd`, and every account the spec names (a user's available
 * balance, a holder) existing. A `reverse` names an approved, posted adjustment that is not a reversal and has no live
 * reversal (refused `ADJUSTMENT_NOT_PENDING`), and is linked to its original's case. `holder_surplus` and
 * `suspense_to_user` must name a `wallet_surplus` case (`VALIDATION`). A linked case, held `FOR UPDATE`, has no other
 * proposed adjustment (`CONFLICT`); a resolved one takes nothing that changes what it holds in suspense (`CONFLICT`)
 * and no template (`RECON_CASE_RESOLVED`). A case gives out no more than it holds (`heldRefusal`), and a move out of
 * suspense larger than suspense holds is refused (`ADJUSTMENT_INSUFFICIENT`). A `holder_surplus` or `holder_loss` on a
 * wallet case names the case's holder (`VALIDATION`) and moves at most its amount (`ADJUSTMENT_TOO_LARGE`). The case gets `adjustment_proposed`. Audits `adjustment:propose` (REC) in the same transaction. Nothing posts until another admin
 * approves.
 */
export async function proposeAdjustment(
  deps: AdjustmentDeps,
  a: AdminCaller,
  i: { spec: ProposedSpec; reconCaseSerial?: string; reason: string },
): Promise<Outcome<{ serial: string }>> {
  if (!can(a.role, "adjustments.propose")) return rejected("ADMIN_FORBIDDEN", "Your role cannot propose adjustments.");
  const at = deps.clock.now();
  // The route asks for sudo too; checked here as well (defence in depth).
  if (sudoLapsed(a, at)) return sudoAgain();
  const reason = noteOf(i.reason);
  if ("refused" in reason) return reason.refused;
  const id = newId();
  return deps.uow.run(async (r): Promise<Outcome<{ serial: string }>> => {
    let spec: StoredAdjustmentSpec;
    let draft: JournalDraft;
    // A template's user comes from its spec (the repo's default); a reversal's from its original.
    let userId: { userId: string | null } | Record<string, never> = {};
    let orig: Adjustment | null = null;
    if (i.spec.template === "reverse") {
      orig = await lockedOriginal(r, i.spec.of);
      if (!orig) return rejected("NOT_FOUND", `There is no adjustment ${i.spec.of}.`);
      const refusal = await reversalRefusal(r, orig, null);
      if (refusal) return refusal;
      spec = { template: "reverse", of: orig.id, amount: orig.amount };
      userId = { userId: orig.userId };
      draft = await reversalOf(r, orig, id);
    } else {
      if (SUSPENSE_TEMPLATES.has(i.spec.template) && i.reconCaseSerial === undefined) return notOnSurplusCase(i.spec.template);
      try {
        draft = adjustmentEntry(i.spec, id);
      } catch (e) {
        if (e instanceof RangeError) return rejected("VALIDATION", e.message);
        throw e;
      }
      for (const p of draft.postings) {
        if (!COUNTERPARTS.has(p.accountKey) && !(await r.ledger.exists(p.accountKey))) return rejected("NOT_FOUND", `There is no account ${p.accountKey}.`);
      }
      spec = i.spec;
    }
    const risk = (await r.config.effective("risk_settings", at)).value;
    if (spec.amount > parseUsd(risk.adjustmentMaxUsd)) return rejected("ADJUSTMENT_TOO_LARGE", `An adjustment can be at most $${risk.adjustmentMaxUsd}.`);
    // The case: a reversal's is its original's; a template's is the one named. Held FOR UPDATE, so two proposals on
    // one case cannot both pass the checks below.
    let c: ReconCase | null = null;
    if (orig) {
      c = orig.reconCaseId === null ? null : await r.recon.caseForUpdate(orig.reconCaseId);
      if (orig.reconCaseId !== null && !c) throw new Error(`adjustment ${orig.id} links a missing case`);
      if (i.reconCaseSerial !== undefined && i.reconCaseSerial !== c?.serial) {
        return rejected("VALIDATION", `A reversal is linked to its original's case${c ? `, ${c.serial}` : ", and it has none"}.`);
      }
    } else if (i.reconCaseSerial !== undefined) {
      const seen = await r.recon.caseBySerial(i.reconCaseSerial);
      c = seen ? await r.recon.caseForUpdate(seen.id) : null;
      if (!c) return rejected("NOT_FOUND", `There is no case ${i.reconCaseSerial}.`);
    }
    if (c) {
      const change = suspenseChange(draft.postings);
      if (SUSPENSE_TEMPLATES.has(spec.template) && c.kind !== "wallet_surplus") return notOnSurplusCase(spec.template);
      const off = walletCaseRefusal(c, spec);
      if (off) return off;
      if (c.status === "resolved") {
        const refusal = heldRefusal(c, 0n, change, orig?.serial ?? null);
        if (refusal) return refusal;
        if (!orig) return rejected("RECON_CASE_RESOLVED", `Case ${c.serial} is already resolved.`);
      }
      const pending = await r.adjustments.proposedForCase(c.id);
      if (pending) return rejected("CONFLICT", `Case ${c.serial} already has a pending adjustment, ${pending.serial}. Decide or cancel it first.`);
      const held = spec.template === "holder_surplus" ? await r.adjustments.heldSurplusForCase(c.id) : null;
      if (held) return secondSurplus(r, c, held);
      if (change < 0n) {
        const refusal = heldRefusal(c, await r.adjustments.suspenseHeldForCase(c.id), change, orig?.serial ?? null);
        if (refusal) return refusal;
      }
    }
    // A first look, so a move from an empty suspense is never proposed; approval checks again under the lock.
    const fromSuspense = suspenseDebit(draft);
    if (fromSuspense > 0n && (await suspenseHeld(r)) < fromSuspense) return suspenseShort(fromSuspense);
    const reconCaseId = c?.id ?? null;
    const { serial } = await r.adjustments.propose({ id, spec, ...userId, reconCaseId, reason: reason.note, proposedBy: a.adminId, proposedAt: at });
    if (reconCaseId !== null) await r.recon.appendCaseEvent(reconCaseId, { at, actor: a.adminId, event: "adjustment_proposed", detail: { adjustmentId: id, serial } });
    await r.compliance.audit(auditRow(a, at, "adjustment:propose", { serial, template: spec.template, amount: spec.amount }, reason.note));
    return ok({ serial });
  });
}

/**
 * The checker's step (D9). A session whose role may not `adjustments.approve` is refused (`ADMIN_FORBIDDEN`), and a
 * session whose sudo has lapsed `ADMIN_SUDO_REQUIRED`, before anything is read. Then, in one transaction under the adjustment's row lock:
 * 1. Only a `proposed` adjustment (`ADJUSTMENT_NOT_PENDING`).
 * 2. One proposed `ADJUSTMENT_EXPIRY_MS` ago or more is marked `cancelled` (no decider, note `expired`), with
 *    `adjustment_cancelled` on its case and an `adjustment:expire` audit row, both as `system` (the triggering admin
 *    only in the note); committed, and refused `ADJUSTMENT_EXPIRED`.
 * 3. Never the maker, from any session (`ADJUSTMENT_SAME_ADMIN`).
 * 4. The checker's role and status are read from the database here, not from the session: an active admin who may
 *    `adjustments.approve` (`ADMIN_FORBIDDEN`), an owner when `needsOwner` applies (`ADJUSTMENT_NEEDS_OWNER`).
 * 5. Approve: builds the entry (a reversal re-checks its original, held `FOR UPDATE`, and negates the postings stored
 *    under its entry). The linked case, held `FOR UPDATE`: a suspense template needs a `wallet_surplus` one
 *    (`VALIDATION`); nothing changes what a resolved case holds (`CONFLICT`), and a template on a case resolved since is
 *    `RECON_CASE_RESOLVED`; a second held surplus is `CONFLICT`; nothing takes more out of suspense than the case holds
 *    (`heldRefusal`); a wallet case's holder and amount are checked again (`walletCaseRefusal`). Refuses `ADJUSTMENT_INSUFFICIENT` when it would take any user's available balance below zero,
 *    read under the user-row lock (D10: no debt model), or `settle:suspense`, `settle:fee_wallet` or a holder below
 *    zero, each read under its debit lock (suspense, then the fee wallet, then holders by key);
 *    creates the settle-side counterparts; then approves, posts and records the entry (`setEntry`), appends
 *    `adjustment_posted` to a linked case and resolves it: a `wallet_surplus` case only once it holds nothing in
 *    suspense after the post, any other open case always. Reject: marks it `rejected` and appends `adjustment_rejected`.
 * 6. Audits `adjustment:approve` or `adjustment:reject` (REC).
 * Every refusal but the expiry changes nothing; any failure after the first write rolls everything back.
 */
export async function decideAdjustment(
  deps: AdjustmentDeps,
  a: AdminCaller,
  i: { serial: string; decision: "approve" | "reject"; note: string },
): Promise<Outcome<{ status: "approved" | "rejected"; entryId?: string }>> {
  // The session's role and sudo first: a caller who may not decide must not even commit an expiry. The role is read
  // again from the database below.
  if (!can(a.role, "adjustments.approve")) return rejected("ADMIN_FORBIDDEN", "Your role cannot decide adjustments.");
  const at = deps.clock.now();
  if (sudoLapsed(a, at)) return sudoAgain();
  const decision = noteOf(i.note);
  if ("refused" in decision) return decision.refused;
  const { note } = decision;
  return deps.uow.run(async (r): Promise<Outcome<{ status: "approved" | "rejected"; entryId?: string }>> => {
    const adj = await r.adjustments.forUpdate(i.serial);
    if (!adj) return rejected("NOT_FOUND", `There is no adjustment ${i.serial}.`);
    if (adj.status !== "proposed") return rejected("ADJUSTMENT_NOT_PENDING", `${adj.serial} is ${adj.status}, not waiting for a decision.`);
    if (at.getTime() - adj.proposedAt.getTime() >= ADJUSTMENT_EXPIRY_MS) {
      if (!(await r.adjustments.decide(adj.id, { status: "cancelled", by: null, at, note: "expired" }))) throw new Error(`adjustment ${adj.id} did not expire under its row lock`);
      await caseEvent(r, adj, at, ADJUSTMENT_SYSTEM_ACTOR, "adjustment_cancelled", { reason: "expired" });
      await r.compliance.audit({
        at,
        actor: ADJUSTMENT_SYSTEM_ACTOR,
        action: "adjustment:expire",
        subjectId: adj.serial,
        note: `expired on decide by ${a.adminId}`,
        category: "REC",
        target: adj.serial,
        after: `${adj.template} ${formatUsd(adj.amount)}`,
        requestId: a.requestId,
      });
      return rejected("ADJUSTMENT_EXPIRED", `${adj.serial} was proposed 7 or more days ago and has expired. Propose it again.`);
    }
    if (adj.proposedBy === a.adminId) return rejected("ADJUSTMENT_SAME_ADMIN", "Another admin must decide an adjustment you proposed.");
    const me = await r.admin.adminById(a.adminId);
    if (!me || me.status !== "active" || !can(me.role, "adjustments.approve")) return rejected("ADMIN_FORBIDDEN", "Your role cannot decide adjustments.");
    const risk = (await r.config.effective("risk_settings", at)).value;
    if (needsOwner(adj.amount, parseUsd(risk.adjustmentOwnerAboveUsd)) && me.role !== "owner") {
      return rejected("ADJUSTMENT_NEEDS_OWNER", `An adjustment of $${risk.adjustmentOwnerAboveUsd} or more needs an Owner to decide it.`);
    }
    const audited = { serial: adj.serial, template: adj.template, amount: adj.amount };

    if (i.decision === "reject") {
      if (!(await r.adjustments.decide(adj.id, { status: "rejected", by: a.adminId, at, note }))) throw new Error(`adjustment ${adj.id} was not rejected under its row lock`);
      await caseEvent(r, adj, at, a.adminId, "adjustment_rejected");
      await r.compliance.audit(auditRow(a, at, "adjustment:reject", audited, note));
      return ok({ status: "rejected" });
    }

    let draft: JournalDraft;
    let orig: Adjustment | null = null;
    if (adj.spec.template === "reverse") {
      orig = await lockedOriginal(r, adj.spec.of);
      if (!orig) throw new Error(`adjustment ${adj.id} reverses a missing adjustment`);
      const refusal = await reversalRefusal(r, orig, adj.id);
      if (refusal) return refusal;
      draft = await reversalOf(r, orig, adj.id);
    } else {
      draft = templateEntry(adj.spec, adj.id);
    }
    // The linked case, held FOR UPDATE: one resolved since the proposal is never corrected twice.
    const linked = adj.reconCaseId === null ? null : await r.recon.caseForUpdate(adj.reconCaseId);
    if (adj.reconCaseId !== null && !linked) throw new Error(`adjustment ${adj.id} links a missing case`);
    if (SUSPENSE_TEMPLATES.has(adj.template) && linked?.kind !== "wallet_surplus") return notOnSurplusCase(adj.template);
    const change = suspenseChange(draft.postings);
    if (linked?.status === "resolved") {
      const refusal = heldRefusal(linked, 0n, change, orig?.serial ?? null);
      if (refusal) return refusal;
      // A reversal that leaves suspense alone may still post against a resolved case; a template may not.
      if (!orig) return rejected("RECON_CASE_RESOLVED", `Case ${linked.serial} was resolved after ${adj.serial} was proposed. Reject or cancel it instead.`);
    }
    if (linked) {
      // A surplus case holds one surplus at a time: a second would count the same money twice.
      const alreadyHeld = adj.template === "holder_surplus" ? await r.adjustments.heldSurplusForCase(linked.id) : null;
      if (alreadyHeld) return secondSurplus(r, linked, alreadyHeld);
      // Again under the case lock: a later run may have shrunk the case since the proposal.
      const off = walletCaseRefusal(linked, adj.spec);
      if (off) return off;
      if (change < 0n) {
        const refusal = heldRefusal(linked, await r.adjustments.suspenseHeldForCase(linked.id), change, orig?.serial ?? null);
        if (refusal) return refusal;
      }
    }
    for (const d of debitedUsers(draft)) {
      await r.accounts.lockCashoutProfile(d.userId);
      if ((await r.ledger.balance(userAvailable(d.userId))) < d.amount) {
        return rejected("ADJUSTMENT_INSUFFICIENT", `The user's available balance is below ${formatUsd(d.amount)}: an adjustment never takes it below zero.`);
      }
    }
    // The same rule for suspense, which has no user row: its debit lock serialises every approval that takes from it.
    const fromSuspense = suspenseDebit(draft);
    if (fromSuspense > 0n) {
      await r.ledger.lockForDebit(settleSuspense());
      if ((await suspenseHeld(r)) < fromSuspense) return suspenseShort(fromSuspense);
    }
    // And for the fee wallet and the holders: never below zero, each read under its debit lock. Locked after
    // suspense, the fee wallet first, then holders by key, so two approvals always lock in the same order.
    for (const { key, amount } of assetDebits(draft)) {
      await r.ledger.lockForDebit(key);
      const has = (await r.ledger.exists(key)) ? await r.ledger.balance(key) : 0n;
      if (has < amount) {
        return rejected("ADJUSTMENT_INSUFFICIENT", `${key} holds less than ${formatUsd(usd(amount))} in the ledger: an adjustment never takes it below zero.`);
      }
    }
    for (const p of draft.postings) {
      const kind = COUNTERPARTS.get(p.accountKey);
      if (kind !== undefined) await r.ledger.ensureAccount(p.accountKey, kind);
    }
    // One transaction: the journal guard checks the key and the approved status, not the postings.
    if (!(await r.adjustments.decide(adj.id, { status: "approved", by: a.adminId, at, note }))) throw new Error(`adjustment ${adj.id} was not approved under its row lock`);
    const { entryId } = await r.ledger.post(draft);
    if (!(await r.adjustments.setEntry(adj.id, entryId))) throw new Error(`adjustment ${adj.id} did not record entry ${entryId}`);
    if (linked) {
      await caseEvent(r, adj, at, a.adminId, "adjustment_posted", { entryId });
      // Money held in suspense is not yet anyone's: a surplus case resolves only once it holds nothing, after any
      // adjustment. Every other case resolves with its adjustment. A resolved case stays as it is.
      const resolves = linked.status !== "resolved" && (linked.kind !== "wallet_surplus" || (await r.adjustments.suspenseHeldForCase(linked.id)) === 0n);
      if (resolves && !(await r.recon.resolve(linked.serial, { by: a.adminId, note, at, adjustmentId: adj.id }))) throw new Error(`case ${linked.serial} was not resolved under its row lock`);
    }
    await r.compliance.audit(auditRow(a, at, "adjustment:approve", audited, note));
    return ok({ status: "approved", entryId });
  });
}

/**
 * The maker withdraws their own proposal: only they may (`ADMIN_FORBIDDEN`), and only while it is `proposed`
 * (`ADJUSTMENT_NOT_PENDING`). Marks it `cancelled` with the maker as decider, appends `adjustment_cancelled` to a
 * linked case and audits `adjustment:cancel` (REC), in one transaction under the row lock.
 */
export async function cancelAdjustment(deps: AdjustmentDeps, a: AdminActor, i: { serial: string; note: string }): Promise<Outcome<{ status: "cancelled" }>> {
  const checked = noteOf(i.note);
  if ("refused" in checked) return checked.refused;
  const { note } = checked;
  const at = deps.clock.now();
  return deps.uow.run(async (r): Promise<Outcome<{ status: "cancelled" }>> => {
    const adj = await r.adjustments.forUpdate(i.serial);
    if (!adj) return rejected("NOT_FOUND", `There is no adjustment ${i.serial}.`);
    if (adj.proposedBy !== a.adminId) return rejected("ADMIN_FORBIDDEN", "Only the admin who proposed an adjustment can cancel it.");
    if (adj.status !== "proposed") return rejected("ADJUSTMENT_NOT_PENDING", `${adj.serial} is ${adj.status}, not waiting for a decision.`);
    if (!(await r.adjustments.decide(adj.id, { status: "cancelled", by: a.adminId, at, note }))) throw new Error(`adjustment ${adj.id} was not cancelled under its row lock`);
    await caseEvent(r, adj, at, a.adminId, "adjustment_cancelled");
    await r.compliance.audit(auditRow(a, at, "adjustment:cancel", { serial: adj.serial, template: adj.template, amount: adj.amount }, note));
    return ok({ status: "cancelled" });
  });
}
