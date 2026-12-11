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
import type { Adjustment, AdjustmentTemplate, AuditRow, Clock, ReconCaseEventKind, Repos, StoredAdjustmentSpec, UnitOfWork } from "@settle/ports";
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

/** What `settle:suspense` holds now: 0 before the first surplus creates it. */
const suspenseHeld = async (r: Repos): Promise<bigint> => ((await r.ledger.exists(settleSuspense())) ? r.ledger.balance(settleSuspense()) : 0n);

const suspenseShort = (amount: bigint): Outcome<never> =>
  rejected("ADJUSTMENT_INSUFFICIENT", `Suspense holds less than ${formatUsd(usd(amount))}: an adjustment never takes it below zero.`);

/**
 * A surplus case's "in suspense for this wallet": what the approved adjustments put into suspense for its subject and
 * have not taken out, never more than suspense holds. Null for any other kind of case.
 */
export async function caseSuspenseHeld(r: Repos, c: { kind: string; subjectKey: string }): Promise<bigint | null> {
  if (c.kind !== "wallet_surplus") return null;
  const put = await r.console.suspensePutBy(c.subjectKey);
  const total = await suspenseHeld(r);
  const held = put < total ? put : total;
  return held > 0n ? held : 0n;
}

/** Why a second surplus may not be held for the case: it already holds `held` (CONFLICT). */
const secondSurplus = (caseSerial: string, held: Adjustment): Outcome<never> =>
  rejected("CONFLICT", `${caseSerial} already holds a surplus in suspense, ${held.serial}. Move it to the user, or reverse ${held.serial}, first.`);

/**
 * Why `orig` may not be reversed for its case: reversing a move out of suspense puts the money back in suspense for
 * the case it was linked to, and a resolved case cannot reopen (the database refuses it).
 */
async function reopenRefusal(r: Repos, orig: Adjustment): Promise<Outcome<never> | null> {
  if (orig.template !== "suspense_to_user" || orig.reconCaseId === null) return null;
  const c = await r.recon.caseForUpdate(orig.reconCaseId);
  if (c?.status !== "resolved") return null;
  return rejected("CONFLICT", `Reversing ${orig.serial} would put money back in suspense for ${c.serial}, which is resolved and cannot reopen. Nothing was changed.`);
}

/** The original of a reversal, held `FOR UPDATE`. */
async function lockedOriginal(r: Repos, idOrSerial: string): Promise<Adjustment | null> {
  const seen = await r.adjustments.get(idOrSerial);
  return seen ? r.adjustments.forUpdate(seen.serial) : null;
}

/**
 * The maker's step (D9): records a `proposed` adjustment. Needs `adjustments.propose` (the session's role), a reason
 * that passes `checkNote`, an amount within `adjustmentMaxUsd`, and every account the spec names (a user's available
 * balance, a holder) existing. A `reverse` names an approved, posted adjustment that is not a reversal and has no live
 * reversal (refused `ADJUSTMENT_NOT_PENDING`). A linked case (`reconCaseSerial`), held `FOR UPDATE`, must be
 * unresolved (`RECON_CASE_RESOLVED`) with no other proposed adjustment (`CONFLICT`). A move out of suspense larger
 * than suspense holds is refused (`ADJUSTMENT_INSUFFICIENT`), and gets `adjustment_proposed`. Audits `adjustment:propose` (REC) in the same transaction. Nothing posts until another admin
 * approves.
 */
export async function proposeAdjustment(
  deps: AdjustmentDeps,
  a: AdminActor,
  i: { spec: ProposedSpec; reconCaseSerial?: string; reason: string },
): Promise<Outcome<{ serial: string }>> {
  if (!can(a.role, "adjustments.propose")) return rejected("ADMIN_FORBIDDEN", "Your role cannot propose adjustments.");
  const reason = noteOf(i.reason);
  if ("refused" in reason) return reason.refused;
  const at = deps.clock.now();
  const id = newId();
  return deps.uow.run(async (r): Promise<Outcome<{ serial: string }>> => {
    let spec: StoredAdjustmentSpec;
    // A template's user comes from its spec (the repo's default); a reversal's from its original.
    let userId: { userId: string | null } | Record<string, never> = {};
    if (i.spec.template === "reverse") {
      const orig = await lockedOriginal(r, i.spec.of);
      if (!orig) return rejected("NOT_FOUND", `There is no adjustment ${i.spec.of}.`);
      const refusal = (await reversalRefusal(r, orig, null)) ?? (await reopenRefusal(r, orig));
      if (refusal) return refusal;
      spec = { template: "reverse", of: orig.id, amount: orig.amount };
      userId = { userId: orig.userId };
    } else {
      let draft: JournalDraft;
      try {
        draft = adjustmentEntry(i.spec, id);
      } catch (e) {
        if (e instanceof RangeError) return rejected("VALIDATION", e.message);
        throw e;
      }
      for (const p of draft.postings) {
        if (!COUNTERPARTS.has(p.accountKey) && !(await r.ledger.exists(p.accountKey))) return rejected("NOT_FOUND", `There is no account ${p.accountKey}.`);
      }
      // A first look, so a move from an empty suspense is never proposed; approval checks again under the lock.
      const fromSuspense = suspenseDebit(draft);
      if (fromSuspense > 0n && (await suspenseHeld(r)) < fromSuspense) return suspenseShort(fromSuspense);
      spec = i.spec;
    }
    const risk = (await r.config.effective("risk_settings", at)).value;
    if (spec.amount > parseUsd(risk.adjustmentMaxUsd)) return rejected("ADJUSTMENT_TOO_LARGE", `An adjustment can be at most $${risk.adjustmentMaxUsd}.`);
    let reconCaseId: string | null = null;
    if (i.reconCaseSerial !== undefined) {
      const seen = await r.recon.caseBySerial(i.reconCaseSerial);
      // Held FOR UPDATE, so two proposals on one case cannot both pass the check below.
      const c = seen ? await r.recon.caseForUpdate(seen.id) : null;
      if (!c) return rejected("NOT_FOUND", `There is no case ${i.reconCaseSerial}.`);
      if (c.status === "resolved") return rejected("RECON_CASE_RESOLVED", `Case ${c.serial} is already resolved.`);
      const pending = await r.adjustments.proposedForCase(c.id);
      if (pending) return rejected("CONFLICT", `Case ${c.serial} already has a pending adjustment, ${pending.serial}. Decide or cancel it first.`);
      const held = spec.template === "holder_surplus" && c.kind === "wallet_surplus" ? await r.adjustments.heldSurplusForCase(c.id) : null;
      if (held) return secondSurplus(c.serial, held);
      reconCaseId = c.id;
    }
    const { serial } = await r.adjustments.propose({ id, spec, ...userId, reconCaseId, reason: reason.note, proposedBy: a.adminId, proposedAt: at });
    if (reconCaseId !== null) await r.recon.appendCaseEvent(reconCaseId, { at, actor: a.adminId, event: "adjustment_proposed", detail: { adjustmentId: id, serial } });
    await r.compliance.audit(auditRow(a, at, "adjustment:propose", { serial, template: spec.template, amount: spec.amount }, reason.note));
    return ok({ serial });
  });
}

/**
 * The checker's step (D9). A session whose role may not `adjustments.approve` is refused (`ADMIN_FORBIDDEN`) before
 * anything is read. Then, in one transaction under the adjustment's row lock:
 * 1. Only a `proposed` adjustment (`ADJUSTMENT_NOT_PENDING`).
 * 2. One proposed `ADJUSTMENT_EXPIRY_MS` ago or more is marked `cancelled` (no decider, note `expired`), with
 *    `adjustment_cancelled` on its case and an `adjustment:expire` audit row, both as `system` (the triggering admin
 *    only in the note); committed, and refused `ADJUSTMENT_EXPIRED`.
 * 3. Never the maker, from any session (`ADJUSTMENT_SAME_ADMIN`).
 * 4. The checker's role and status are read from the database here, not from the session: an active admin who may
 *    `adjustments.approve` (`ADMIN_FORBIDDEN`), an owner when `needsOwner` applies (`ADJUSTMENT_NEEDS_OWNER`).
 * 5. Approve: builds the entry (a reversal re-checks its original, held `FOR UPDATE`, and negates the postings stored
 *    under its entry); refuses `RECON_CASE_RESOLVED` when the linked case, held `FOR UPDATE`, was resolved since; refuses
 *    `ADJUSTMENT_INSUFFICIENT` when it would take any user's available balance below zero, read under the user-row
 *    lock (D10: no debt model), or `settle:suspense` below zero, read under its debit lock; creates the settle-side counterparts; then approves, posts and records the entry
 *    (`setEntry`), and resolves a linked case with `adjustment_posted`, except a `holder_surplus` on a
 *    `wallet_surplus` case: that parks the money in suspense and leaves the case open for the move to the user. Reject: marks it `rejected` and appends
 *    `adjustment_rejected`.
 * 6. Audits `adjustment:approve` or `adjustment:reject` (REC).
 * Every refusal but the expiry changes nothing; any failure after the first write rolls everything back.
 */
export async function decideAdjustment(
  deps: AdjustmentDeps,
  a: AdminActor,
  i: { serial: string; decision: "approve" | "reject"; note: string },
): Promise<Outcome<{ status: "approved" | "rejected"; entryId?: string }>> {
  // The session's role first: a caller who may not decide must not even commit an expiry. The role is read again
  // from the database below.
  if (!can(a.role, "adjustments.approve")) return rejected("ADMIN_FORBIDDEN", "Your role cannot decide adjustments.");
  const decision = noteOf(i.note);
  if ("refused" in decision) return decision.refused;
  const { note } = decision;
  const at = deps.clock.now();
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
    if (adj.spec.template === "reverse") {
      const orig = await lockedOriginal(r, adj.spec.of);
      if (!orig) throw new Error(`adjustment ${adj.id} reverses a missing adjustment`);
      const refusal = (await reversalRefusal(r, orig, adj.id)) ?? (await reopenRefusal(r, orig));
      if (refusal) return refusal;
      draft = await reversalOf(r, orig, adj.id);
    } else {
      draft = templateEntry(adj.spec, adj.id);
    }
    // The linked case, held FOR UPDATE: one resolved since the proposal is never corrected twice.
    const linked = adj.reconCaseId === null ? null : await r.recon.caseForUpdate(adj.reconCaseId);
    if (adj.reconCaseId !== null && !linked) throw new Error(`adjustment ${adj.id} links a missing case`);
    if (linked?.status === "resolved") {
      return rejected("RECON_CASE_RESOLVED", `Case ${linked.serial} was resolved after ${adj.serial} was proposed. Reject or cancel it instead.`);
    }
    // A surplus case holds one surplus at a time: a second would count the same money twice.
    const parks = adj.template === "holder_surplus" && linked?.kind === "wallet_surplus";
    const alreadyHeld = parks && linked ? await r.adjustments.heldSurplusForCase(linked.id) : null;
    if (alreadyHeld && linked) return secondSurplus(linked.serial, alreadyHeld);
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
      // A surplus parked in suspense is not yet anyone's: its case stays open until moves to the user empty it.
      const stillHeld = adj.template === "suspense_to_user" ? ((await caseSuspenseHeld(r, linked)) ?? 0n) : 0n;
      if (!parks && stillHeld === 0n && !(await r.recon.resolve(linked.serial, { by: a.adminId, note, at, adjustmentId: adj.id }))) throw new Error(`case ${linked.serial} was not resolved under its row lock`);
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
