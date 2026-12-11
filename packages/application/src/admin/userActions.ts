import { can, formatUsd, heldOnResolve, NEEDS_SUDO, newId, ok, rejected, usd, type AdminActor, type AdminPermission, type Outcome } from "@settle/contracts";
import type { AuditCategory, AuditRow, Clock, ConsoleUser, Logger, ReconCase, Repos, UnitOfWork } from "@settle/ports";
import { REVIEW_KINDS, settleCheck } from "../compliance/documentPoll.js";
import { isId } from "../links/links.js";
import { refuse } from "../payouts/refusal.js";
import { caseSuspenseHeld, reversibleSurplus } from "../recon/adjustments.js";
import { RECON_RUN_TOPIC, type ReconRunPayload } from "../recon/run.js";
import { confirmContacts, releaseRecovery, unfreezeUser, type AuditActor, type ReleaseRefusal } from "../recovery/unfreeze.js";
import { actorOf, checkReason, sudoLapsed, type AdminCaller } from "./auth.js";

/** The console's user, reconciliation and case actions run on the admin connection (`settle_admin`). */
export type UserActionDeps = { uow: UnitOfWork; clock: Clock; log: Logger };

/** Reveals per admin (D18): 20 an hour, in `rate_events` bucket `route:admin_reveal:{adminId}`. */
export const REVEAL_LIMIT = { count: 20, windowMs: 3_600_000 } as const;

const forbidden = <T>(): Outcome<T> => rejected("ADMIN_FORBIDDEN", "Your role can't do that.");
const noUser = <T>(): Outcome<T> => rejected("NOT_FOUND", "No such user.");

/**
 * The gate of every action here, before any read: the role holds `perm` (D16), a fresh passkey check when the
 * permission needs one (`NEEDS_SUDO`, D15), and a reason that passes `checkNote` (D17). Answers the checked reason.
 */
function gate(a: AdminCaller, perm: AdminPermission, now: Date, reason: string): { note: string } | Outcome<never> {
  if (!can(a.role, perm)) return forbidden();
  if (NEEDS_SUDO.has(perm) && sudoLapsed(a, now)) return rejected("ADMIN_SUDO_REQUIRED", "Confirm it's you with your passkey, then try again.");
  return checkReason(reason);
}

/** The audit row of a console action (D17): `admin:{id}`, the admin, the request and how the session signed in. */
const auditRow = (a: AdminActor, category: AuditCategory, row: Omit<AuditRow, "actor" | "adminId" | "category" | "requestId" | "auth">): AuditRow => ({
  ...row,
  actor: actorOf(a.adminId),
  adminId: a.adminId,
  category,
  requestId: a.requestId,
  auth: a.auth,
});

/** The console's actor for the recovery module's own audit rows (it picks each row's category). */
const auditActor = (a: AdminActor): AuditActor => ({ actor: actorOf(a.adminId), adminId: a.adminId, requestId: a.requestId, auth: a.auth });

const userOf = (r: Repos, username: string): Promise<ConsoleUser | null> => r.console.userByUsername(username);

/** Raised inside a transaction so everything it wrote rolls back, answering `outcome`. */
class Rollback extends Error {
  constructor(readonly outcome: Outcome<never>) {
    super("rolled back");
  }
}

async function rollbackOn<T>(fn: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Rollback) return e.outcome;
    throw e;
  }
}

// ---- users ------------------------------------------------------------------------------------------------

/**
 * `users.freeze`, sudo, reason. Sets `frozen_at` now under the user-row lock, audited `freeze` (USR). Money stops
 * leaving (ACCOUNT_FROZEN); signing in and getting paid still work. An account already frozen is CONFLICT.
 */
export async function freezeUser(deps: UserActionDeps, a: AdminCaller, i: { username: string; reason: string }): Promise<Outcome<{ frozenAt: string }>> {
  const at = deps.clock.now();
  const g = gate(a, "users.freeze", at, i.reason);
  if (!("note" in g)) return g;
  return deps.uow.run(async (r): Promise<Outcome<{ frozenAt: string }>> => {
    const u = await userOf(r, i.username);
    if (!u) return noUser();
    const profile = await r.accounts.lockCashoutProfile(u.id);
    if (!profile) return noUser();
    if (profile.frozenAt) return rejected("CONFLICT", "This account is already frozen.");
    await r.accounts.setFrozen(u.id, at);
    await r.compliance.audit(auditRow(a, "USR", { at, action: "freeze", subjectId: u.id, target: u.username, note: g.note, after: "frozen" }));
    return ok({ frozenAt: at.toISOString() });
  });
}

/** The user's id, read in its own transaction, for the recovery module's calls (which take the user-row lock). */
const userIdOf = (deps: UserActionDeps, username: string): Promise<string | null> => deps.uow.run(async (r) => (await userOf(r, username))?.id ?? null);

/**
 * `users.unfreeze`, sudo, reason: `unfreezeUser` (the chain check, ADR 0013), which writes `unfreeze` and one
 * `unfreeze:release-recovery` per released attempt (USR), or on a refusal that opened the user's changes,
 * `unfreeze:read-contacts`. A refusal is `UNFREEZE_REFUSED` with `detail.lines` (masked, joined by newlines); an
 * account that is not frozen is `NOT_FROZEN`.
 */
export async function unfreezeFromConsole(
  deps: UserActionDeps,
  a: AdminCaller,
  i: { username: string; release: string[]; reason: string },
): Promise<Outcome<{ closed: number; released: number; skipped: string[]; ended: number }>> {
  const g = gate(a, "users.unfreeze", deps.clock.now(), i.reason);
  if (!("note" in g)) return g;
  const userId = await userIdOf(deps, i.username);
  if (!userId) return noUser();
  const done = await unfreezeUser(deps, { userId, actor: auditActor(a), note: g.note, release: i.release });
  if (done.kind === "not_frozen") return rejected("NOT_FROZEN", "This account is not frozen.");
  if (done.kind === "refused") return refuse("UNFREEZE_REFUSED", "This account can't be unfrozen yet. Nothing was changed.", { lines: done.lines.join("\n") });
  return ok({ closed: done.closed, released: done.released, skipped: done.skipped, ended: done.ended });
}

/**
 * `contacts.confirm` (Owner only), sudo, reason: `confirmContacts`, which writes `contacts:confirm` then `unfreeze`
 * (USR). Refusals: `not_frozen` is NOT_FROZEN, `not_in_chain` is VALIDATION, `contact_taken` is CONTACT_IN_USE.
 */
export async function confirmContactsFromConsole(
  deps: UserActionDeps,
  a: AdminCaller,
  i: { username: string; keep: { snapshotOf: string } | "current"; reason: string },
): Promise<Outcome<{ revoked: number; undone: number; ended: number }>> {
  const g = gate(a, "contacts.confirm", deps.clock.now(), i.reason);
  if (!("note" in g)) return g;
  const userId = await userIdOf(deps, i.username);
  if (!userId) return noUser();
  const done = await confirmContacts(deps, { userId, keep: i.keep, actor: auditActor(a), note: g.note });
  if (done.kind === "done") return ok({ revoked: done.revoked, undone: done.undone, ended: done.ended });
  if (done.reason === "not_frozen") return rejected("NOT_FROZEN", "This account is not frozen.");
  if (done.reason === "not_in_chain") return rejected("VALIDATION", "That change is not one of this account's recent changes. Nothing was changed.");
  return rejected("CONTACT_IN_USE", "A contact in that snapshot now belongs to another account. Nothing was changed.");
}

/**
 * `codes.unlock`, sudo, reason. Ends the user's code lockouts (`AdminRepo.unlockCodes`: sign-in, step-up and
 * recovery code buckets), audited `codes:unlock` (USR) with how many requests were cleared.
 */
export async function unlockUserCodes(deps: UserActionDeps, a: AdminCaller, i: { username: string; reason: string }): Promise<Outcome<{ cleared: number }>> {
  const at = deps.clock.now();
  const g = gate(a, "codes.unlock", at, i.reason);
  if (!("note" in g)) return g;
  return deps.uow.run(async (r): Promise<Outcome<{ cleared: number }>> => {
    const u = await userOf(r, i.username);
    if (!u) return noUser();
    const cleared = await r.admin.unlockCodes(u.id);
    await r.compliance.audit(auditRow(a, "USR", { at, action: "codes:unlock", subjectId: u.id, target: u.username, note: g.note, after: String(cleared) }));
    return ok({ cleared });
  });
}

/**
 * `wallet.reprovision`, sudo, reason. Queues `wallet.provision` again (key `wallet.provision:{userId}:{requestId}`,
 * so a retried request queues once), audited `wallet:reprovision` (USR). A ready wallet is CONFLICT.
 */
export async function reprovisionUserWallet(deps: UserActionDeps, a: AdminCaller, i: { username: string; reason: string }): Promise<Outcome<{ queued: true }>> {
  const at = deps.clock.now();
  const g = gate(a, "wallet.reprovision", at, i.reason);
  if (!("note" in g)) return g;
  return deps.uow.run(async (r): Promise<Outcome<{ queued: true }>> => {
    const u = await userOf(r, i.username);
    if (!u) return noUser();
    if (u.walletStatus === "ready") return rejected("CONFLICT", "This wallet is ready. There is nothing to provision.");
    await r.outbox.enqueue({ topic: "wallet.provision", key: `wallet.provision:${u.id}:${a.requestId}`, payload: { userId: u.id }, availableAt: at });
    await r.compliance.audit(auditRow(a, "USR", { at, action: "wallet:reprovision", subjectId: u.id, target: u.username, note: g.note, before: u.walletStatus }));
    return ok({ queued: true });
  });
}

/** `notes.add` (no sudo): an internal note on the user, its text checked like a reason, audited `note:add` (USR). */
export async function addUserNote(deps: UserActionDeps, a: AdminCaller, i: { username: string; text: string }): Promise<Outcome<{ id: string }>> {
  const at = deps.clock.now();
  const g = gate(a, "notes.add", at, i.text);
  if (!("note" in g)) return g;
  return deps.uow.run(async (r): Promise<Outcome<{ id: string }>> => {
    const u = await userOf(r, i.username);
    if (!u) return noUser();
    const id = newId();
    await r.admin.insertNote({ id, userId: u.id, adminId: a.adminId, text: g.note, createdAt: at });
    await r.compliance.audit(auditRow(a, "USR", { at, action: "note:add", subjectId: u.id, target: u.username, note: g.note, after: id }));
    return ok({ id });
  });
}

const BANK_FIELD = /^bank:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * `pii.reveal`, sudo, reason (D18): one email, phone or bank account number (`bank:{id}`, a verified account), in
 * full. BVN and NIN are never revealed. In one transaction: one of the admin's 20 reveals an hour (`RATE_LIMITED`
 * past them), then the audit row `pii:reveal:{field}` (PII), then the read. The value leaves only once that
 * transaction commits, so a failed audit reveals nothing; a field that is not there rolls everything back (NOT_FOUND).
 */
export async function revealUserField(deps: UserActionDeps, a: AdminCaller, i: { username: string; field: string; reason: string }): Promise<Outcome<{ value: string }>> {
  const at = deps.clock.now();
  const g = gate(a, "pii.reveal", at, i.reason);
  if (!("note" in g)) return g;
  const bankId = BANK_FIELD.exec(i.field)?.[1]?.toLowerCase();
  if (i.field !== "email" && i.field !== "phone" && bankId === undefined) return rejected("VALIDATION", "Only an email, a phone or a bank account can be revealed.");
  const field = bankId === undefined ? i.field : `bank:${bankId}`;
  return rollbackOn(() =>
    deps.uow.run(async (r): Promise<Outcome<{ value: string }>> => {
      const u = await userOf(r, i.username);
      if (!u) return noUser();
      const allowed = await r.identity.consumeRate([{ bucket: `route:admin_reveal:${a.adminId}`, limit: REVEAL_LIMIT.count, windowMs: REVEAL_LIMIT.windowMs }], at);
      if (!allowed) return rejected("RATE_LIMITED", "You've revealed 20 values in the last hour. Try again later. Nothing was revealed.");
      // The audit row first: nothing is read until the reveal is recorded.
      await r.compliance.audit(auditRow(a, "PII", { at, action: `pii:reveal:${field}`, subjectId: u.id, target: u.username, note: g.note }));
      let value: string | undefined;
      if (bankId !== undefined) value = (await r.accounts.bankAccountForPayout(u.id, bankId))?.accountNumber;
      else value = (await r.accounts.contactsOf(u.id)).find((c) => c.kind === field)?.value;
      if (value === undefined) throw new Rollback(rejected("NOT_FOUND", "There is nothing to reveal there."));
      return ok({ value });
    }),
  );
}

// ---- reconciliation ------------------------------------------------------------------------------------------

/**
 * "Run now" (`recon.resolve`, sudo, reason). RECON_RUNNING while a run is `requested` or `running`; else queues
 * `RECON_RUN_TOPIC` with a new run id, audited `recon:run` (REC). The worker only records the `requested` run; the
 * recon loop starts it within 30 s.
 */
export async function requestReconRun(deps: UserActionDeps, a: AdminCaller, i: { reason: string }): Promise<Outcome<{ runId: string }>> {
  const at = deps.clock.now();
  const g = gate(a, "recon.resolve", at, i.reason);
  if (!("note" in g)) return g;
  return deps.uow.run(async (r): Promise<Outcome<{ runId: string }>> => {
    // One request at a time: a second click waits here, then finds the first one's run (or its queued request).
    await r.recon.lockRunRequests();
    const active = await r.recon.activeRun();
    if (active) {
      return refuse("RECON_RUNNING", active.status === "running" ? "A reconciliation is running now." : "A reconciliation is about to start.", { runId: active.id });
    }
    const queued = (await r.recon.queuedRunRequests(RECON_RUN_TOPIC)).find(isRunPayload);
    if (queued) return refuse("RECON_RUNNING", "A reconciliation is about to start.", { runId: queued.runId });
    const runId = newId();
    const payload: ReconRunPayload = { runId, requestedBy: a.adminId };
    await r.outbox.enqueue({ topic: RECON_RUN_TOPIC, key: `recon.run:${runId}`, payload, availableAt: at });
    await r.compliance.audit(auditRow(a, "REC", { at, action: "recon:run", subjectId: runId, target: runId, note: g.note }));
    return ok({ runId });
  });
}

const isRunPayload = (p: unknown): p is ReconRunPayload => typeof p === "object" && p !== null && typeof (p as { runId?: unknown }).runId === "string";

/** The case by serial, held `FOR UPDATE`: refusals for an unknown or resolved one. */
async function lockedCase(r: Repos, serial: string): Promise<{ c: ReconCase } | { refused: Outcome<never> }> {
  const seen = await r.recon.caseBySerial(serial.trim().toUpperCase());
  const c = seen ? await r.recon.caseForUpdate(seen.id) : null;
  if (!c) return { refused: rejected("NOT_FOUND", "No such discrepancy.") };
  if (c.status === "resolved") return { refused: rejected("RECON_CASE_RESOLVED", `${c.serial} is already resolved.`) };
  return { c };
}

/**
 * `recon.resolve`, sudo, reason: resolves a discrepancy with no adjustment (explained), audited `recon:resolve` (REC).
 * A case with a proposed adjustment waiting is CONFLICT: decide or cancel it first. So is a surplus case that still
 * holds money in suspense (`heldOnResolve`).
 */
export async function resolveReconCase(deps: UserActionDeps, a: AdminCaller, i: { serial: string; reason: string }): Promise<Outcome<{ status: "resolved" }>> {
  const at = deps.clock.now();
  const g = gate(a, "recon.resolve", at, i.reason);
  if (!("note" in g)) return g;
  return deps.uow.run(async (r): Promise<Outcome<{ status: "resolved" }>> => {
    const locked = await lockedCase(r, i.serial);
    if ("refused" in locked) return locked.refused;
    const { c } = locked;
    const pending = await r.adjustments.proposedForCase(c.id);
    if (pending) return rejected("CONFLICT", `${c.serial} has an adjustment waiting, ${pending.serial}. Decide or cancel it first.`);
    // Money held in suspense for the case must leave by an adjustment, or it would sit there with no open case.
    const held = await caseSuspenseHeld(r, c);
    if (held !== null && held > 0n) {
      const surplus = await reversibleSurplus(r, c.id, held);
      return rejected("CONFLICT", heldOnResolve(c.serial, formatUsd(usd(held)), surplus?.serial ?? null));
    }
    if (!(await r.recon.resolve(c.serial, { by: a.adminId, note: g.note, at }))) throw new Error(`case ${c.serial} was not resolved under its row lock`);
    await r.compliance.audit(auditRow(a, "REC", { at, action: "recon:resolve", subjectId: c.serial, target: c.serial, note: g.note, before: c.status, after: "resolved" }));
    return ok({ status: "resolved" });
  });
}

/**
 * `recon.escalate` (no sudo), reason: escalates an open discrepancy, audited `recon:escalate` (REC). Logs
 * `recon.case_escalated` at error level (an alert) for a critical case, at info otherwise. An escalated case is
 * CONFLICT.
 */
export async function escalateReconCase(deps: UserActionDeps, a: AdminCaller, i: { serial: string; reason: string }): Promise<Outcome<{ status: "escalated" }>> {
  const at = deps.clock.now();
  const g = gate(a, "recon.escalate", at, i.reason);
  if (!("note" in g)) return g;
  const done = await deps.uow.run(async (r): Promise<Outcome<{ serial: string; kind: string; severity: string }>> => {
    const locked = await lockedCase(r, i.serial);
    if ("refused" in locked) return locked.refused;
    const { c } = locked;
    if (c.status !== "open") return rejected("CONFLICT", `${c.serial} is already escalated.`);
    if (!(await r.recon.escalate(c.serial, a.adminId, g.note, at))) throw new Error(`case ${c.serial} was not escalated under its row lock`);
    await r.compliance.audit(auditRow(a, "REC", { at, action: "recon:escalate", subjectId: c.serial, target: c.serial, note: g.note, before: "open", after: "escalated" }));
    return ok({ serial: c.serial, kind: c.kind, severity: c.severity });
  });
  if (done.kind !== "ok") return done;
  const fields = { ...done.value, adminId: a.adminId };
  if (done.value.severity === "critical") deps.log.error("recon.case_escalated", fields);
  else deps.log.info("recon.case_escalated", fields);
  return ok({ status: "escalated" });
}

// ---- compliance cases ------------------------------------------------------------------------------------------

/**
 * `cases.decide`, sudo, reason: closes an open case, audited `case:close` (CASE). A `not_me` case is refused as the
 * CLI refuses it (CONFLICT): unfreezing closes it, and closing it by hand would take its change out of the chain check.
 */
export async function closeComplianceCase(deps: UserActionDeps, a: AdminCaller, i: { caseId: string; reason: string }): Promise<Outcome<{ status: "closed" }>> {
  const at = deps.clock.now();
  const g = gate(a, "cases.decide", at, i.reason);
  if (!("note" in g)) return g;
  return deps.uow.run(async (r): Promise<Outcome<{ status: "closed" }>> => {
    const c = await r.console.complianceCase(i.caseId);
    if (!c) return rejected("NOT_FOUND", "No such case.");
    if (c.kind === "not_me") return rejected("CONFLICT", "Unfreezing the account closes this case. Nothing was changed.");
    // Closing one by hand would leave its check in review with no case: deciding the check closes it.
    if (REVIEW_KINDS.has(c.kind)) return rejected("CONFLICT", "Decide the check this case is about: that closes the case. Nothing was changed.");
    if (!(await r.compliance.closeCase(c.id, actorOf(a.adminId), g.note, at))) return rejected("CONFLICT", "This case is already closed.");
    await r.compliance.audit(auditRow(a, "CASE", { at, action: "case:close", subjectId: c.id, target: c.id, note: g.note, after: "closed" }));
    return ok({ status: "closed" });
  });
}

/**
 * `cases.decide`, sudo, reason: a person's decision on the check an open case is about, through `settleCheck` (the
 * CLI's path), which closes the check's cases and audits `kyc:decide:{decision}` (CASE; the outcome is appended when
 * it differs, as for the CLI). The check must be the case's subject (VALIDATION otherwise).
 */
export async function decideComplianceCase(
  deps: UserActionDeps,
  a: AdminCaller,
  i: { caseId: string; checkId: string; decision: "approve" | "reject"; reason: string },
): Promise<Outcome<{ status: "approved" | "matched" | "rejected" }>> {
  const g = gate(a, "cases.decide", deps.clock.now(), i.reason);
  if (!("note" in g)) return g;
  const c = await deps.uow.run((r) => r.console.complianceCase(i.caseId));
  if (!c) return rejected("NOT_FOUND", "No such case.");
  if (c.status !== "open") return rejected("CONFLICT", "This case is already closed.");
  if (!isId(i.checkId) || c.subjectId !== i.checkId) return rejected("VALIDATION", "That check is not what this case is about.");
  return settleCheck({ uow: deps.uow, clock: deps.clock, log: deps.log }, i.checkId, i.decision, {
    actor: actorOf(a.adminId),
    note: g.note,
    audit: { adminId: a.adminId, requestId: a.requestId, auth: a.auth, category: "CASE" },
  });
}

/**
 * `cases.decide`, sudo, reason: lifts the 30-day hold after "It wasn't me" from one recovery (`releaseRecovery`),
 * audited `recovery:release` (CASE). An unknown attempt is NOT_FOUND; any other refusal is CONFLICT with its reason.
 */
export async function releaseHeldRecovery(deps: UserActionDeps, a: AdminCaller, i: { attemptId: string; reason: string }): Promise<Outcome<{ released: true }>> {
  const g = gate(a, "cases.decide", deps.clock.now(), i.reason);
  if (!("note" in g)) return g;
  if (!isId(i.attemptId)) return rejected("NOT_FOUND", "No such recovery.");
  const refused = await releaseRecovery(deps, { attemptId: i.attemptId, actor: auditActor(a), note: g.note });
  if (refused === null) return ok({ released: true });
  if (refused.reason === "unknown") return rejected("NOT_FOUND", "No such recovery.");
  return rejected("CONFLICT", RELEASE_REFUSED[refused.reason]);
}

/** The console's words for each refusal: never the recovery module's (hold names, the sweep, CLI commands). */
const RELEASE_REFUSED: Record<Exclude<ReleaseRefusal["reason"], "unknown">, string> = {
  not_waiting: "This recovery is not waiting for review, so there is nothing to release.",
  already_released: "This recovery was already released.",
  too_old: "This recovery is more than 7 days old and will end on its own. The person can start again.",
  frozen: "This account is frozen. Release the recovery while unfreezing the account.",
  not_held: "Nothing is holding this recovery back, so there is nothing to release.",
  not_released: "This recovery could not be released. Try again.",
};
