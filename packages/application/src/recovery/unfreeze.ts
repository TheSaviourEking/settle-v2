import { newId } from "@settle/contracts";
import { moneyOutBlock } from "@settle/domain";
import type { AuditCategory, AuditRow, Clock, ContactRef, RecoveryAttemptStep, RecoveryAttemptSummary, Repos, UnitOfWork } from "@settle/ports";
import { maskContact } from "../compliance/notices.js";
import { enqueuePush } from "../notify/pushQueue.js";
import { NOTIFY_SECURITY, type SecurityPayload } from "../notify/securityQueue.js";
import { notMeChain, type NotMeChain } from "./chain.js";
import { RECOVERY_AWAITING_MAX_MS, recoveryHolds } from "./complete.js";

/**
 * Who an ops or admin action is audited as. Spread into every audit row this module writes, so a wider actor (the
 * console's admin id, request id and auth) reaches the row with no edit here.
 */
export type AuditActor = { actor: string; adminId?: string; requestId?: string; auth?: string; category?: AuditCategory };

/** The audit category of each action this module writes, used when the actor names none (the CLI's). */
export const UNFREEZE_AUDIT_CATEGORY = {
  unfreeze: "USR",
  "unfreeze:release-recovery": "USR",
  "contacts:confirm": "USR",
  "unfreeze:read-contacts": "PII",
  "contacts:read": "PII",
  "recovery:release": "CASE",
} as const satisfies Record<string, AuditCategory>;
type UnfreezeAuditAction = keyof typeof UNFREEZE_AUDIT_CATEGORY;

/** One audit row of this module: the actor spread in, its category defaulting to the action's. */
const auditRow = (actor: AuditActor, row: { at: Date; action: UnfreezeAuditAction; subjectId: string; note: string | null }): AuditRow => ({
  ...actor,
  category: actor.category ?? UNFREEZE_AUDIT_CATEGORY[row.action],
  ...row,
});

/** Unfreezing and releasing run on the owner connection only: the app role is refused by database triggers. */
export type UnfreezeDeps = { uow: UnitOfWork; clock: Clock };

/** The steps a recovery is held at while its account is frozen. */
const HELD: readonly RecoveryAttemptStep[] = ["awaiting_review"];

const iso = (d: Date | null): string => (d ? d.toISOString() : "");

/** A list of contacts as ops may read it, masked: "email a···@example.com, phone ···2222", or "none". */
export const contactsLine = (cs: readonly ContactRef[]): string => cs.map((c) => `${c.kind} ${maskContact(c)}`).join(", ") || "none";

const linkOf = (c: NotMeChain["chain"][number], now: Date): string =>
  c.undoneAt !== null ? "link used" : c.notMeExpiresAt.getTime() > now.getTime() ? "link works" : "link expired";

const OUT_OF_ORDER = "a link was pressed out of order; the contacts may still include one a recovery installed; escalate to the founder";

/**
 * The chain check (`notMeChain`) for the user, with the app's TTL. Seeds: the subjects of their open `not_me` cases
 * and every change undone ("It wasn't me") since their last unfreeze (their latest `unfreeze` audit row, matched
 * exactly; ever, if none), so closing a case by hand never takes a press out of the check. `opened` is true when the
 * user has any change at all: their sealed contacts were opened, a read the caller audits (m6).
 */
export async function userChain(r: Repos, userId: string, now: Date): Promise<{ chain: NotMeChain; opened: boolean }> {
  const since = await r.compliance.lastAuditAt("unfreeze", userId);
  const changes = await r.recovery.contactChangesOf(userId);
  const seeds = new Set((await r.compliance.openCasesOf(userId)).filter((c) => c.kind === "not_me").map((c) => c.subjectId));
  for (const c of changes) if (c.undoneAt !== null && (since === null || c.undoneAt.getTime() > since.getTime())) seeds.add(c.id);
  const ttlMs = (await r.config.effective("risk_settings", now)).value.notMeTokenTtlSeconds * 1000;
  return { chain: notMeChain(changes, [...seeds], ttlMs, now), opened: changes.length > 0 };
}

/** Why the chain blocks an unfreeze, one line each, or none when it is clean. Masked contacts only. */
export function chainRefusal(c: NotMeChain, now: Date): string[] {
  if (c.outOfOrder.length > 0) return [OUT_OF_ORDER];
  if (c.live.length === 0) return [];
  return [
    "the account still carries a contact a recovery installed; these changes are still live, newest first:",
    ...c.live.map((x) => `  change ${x.id} made ${iso(x.createdAt)} new ${x.newContact.kind} ${maskContact(x.newContact)} ${linkOf(x, now)}`),
    c.linksWork ? "the owner presses these links, newest first, then run this again" : "escalate to the founder",
  ];
}

/**
 * The dry run's account of the chain: each change (time, live or undone, new contact masked, link), the verdict,
 * and the earliest change's snapshot, masked: the contacts to call, and the account's once the check passes. None
 * when the chain is empty.
 */
export function chainLines(c: NotMeChain, now: Date): string[] {
  if (c.chain.length === 0) return [];
  const lines = c.chain.map((x) => {
    const state = x.undoneAt === null ? "live" : `undone ${iso(x.undoneAt)}`;
    return `change ${x.id} made ${iso(x.createdAt)} ${state} new ${x.newContact.kind} ${maskContact(x.newContact)} ${linkOf(x, now)}`;
  });
  const remedy = c.linksWork ? "the owner presses these links, newest first, then run this again" : "escalate to the founder";
  if (c.outOfOrder.length > 0) lines.push(`verdict: refused (b): ${OUT_OF_ORDER}`);
  else if (c.live.length > 0) lines.push(`verdict: refused (a): ${c.live.length} change(s) still live (listed above); ${remedy}`);
  else lines.push("verdict: clean");
  lines.push(`call the contacts of the earliest change's snapshot: ${contactsLine(c.earliest?.oldContacts ?? [])}`);
  return lines;
}

/** The audit of a read that opened the user's sealed recovery changes. */
const auditRead = (r: Repos, at: Date, actor: AuditActor, userId: string, note: string): Promise<void> =>
  r.compliance.audit(auditRow(actor, { at, action: "unfreeze:read-contacts", subjectId: userId, note }));

/**
 * What an unfreeze would decide on, read only: the chain's lines (`chainLines`) and the user's held recoveries. The
 * read is audited (`unfreeze:read-contacts`, subject the user) whenever any change was opened, even one outside the
 * chain (m6), in the read's transaction.
 */
export async function dryRunUnfreeze(
  deps: UnfreezeDeps,
  i: { userId: string; actor: AuditActor; note: string },
): Promise<{ lines: string[]; held: RecoveryAttemptSummary[] }> {
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    const { chain, opened } = await userChain(r, i.userId, now);
    if (opened) await auditRead(r, now, i.actor, i.userId, i.note);
    return { lines: chainLines(chain, now), held: await r.recovery.attemptSummariesOf(i.userId, HELD) };
  });
}

export type UnfreezeResult =
  /** `held`: the recoveries that were held, for the caller to list. */
  | { kind: "done"; closed: number; released: number; skipped: string[]; ended: number; held: RecoveryAttemptSummary[] }
  | { kind: "refused"; lines: string[]; opened: boolean }
  | { kind: "not_frozen" };

/**
 * The notice the frozen message promised: money can leave again. Queued in the unfreezing transaction, after the freeze
 * is cleared (and any contacts restored), by email, else SMS, and by push. Nothing while a lock still holds money:
 * the words would not be true. Ids only: no reason, case or staff name is in it.
 */
async function tellUnfrozen(r: Repos, userId: string, now: Date): Promise<void> {
  const profile = await r.accounts.getCashoutProfile(userId);
  if (!profile || moneyOutBlock(profile, now) !== null) return;
  const contacts = await r.accounts.contactsOf(userId);
  const channel = contacts.some((c) => c.kind === "email") ? "email" : contacts.length > 0 ? "sms" : null;
  const id = newId();
  if (channel) {
    const payload: SecurityPayload = { template: "account_unfrozen", userId, channel };
    await r.outbox.enqueue({ topic: NOTIFY_SECURITY, key: `account_unfrozen:${userId}:${id}`, payload, availableAt: now });
  }
  await enqueuePush(r, { event: "unfrozen", userId, subjectId: `${userId}:${id}`, now });
}

/**
 * Clears `frozen_at`, closes the user's open `not_me` cases and ends (moves to `dead`) the user's recoveries held at
 * `awaiting_review`, except each named in `release`, with audit rows and the person's notice (`tellUnfrozen`), in one transaction under the user-row lock. A
 * released attempt is marked (`released_at`), which lifts the 30-day hold after "It wasn't me" for it only, and the
 * worker's sweep completes it; one already released is skipped. An id that is not a held attempt of this user is
 * refused.
 *
 * The gate is the clean-account chain check (`userChain`, ADR 0013): it refuses, with no override, while a change in
 * the chain is still live or one was pressed out of order (`chainRefusal`'s lines). A refusal changes nothing; when
 * it opened any change, that read is audited (`unfreeze:read-contacts`) in its own transaction.
 */
export async function unfreezeUser(deps: UnfreezeDeps, i: { userId: string; actor: AuditActor; note: string; release: string[] }): Promise<UnfreezeResult> {
  const at = deps.clock.now();
  const { userId, actor, note } = i;
  const done = await deps.uow.run(async (r): Promise<UnfreezeResult> => {
    const profile = await r.accounts.lockCashoutProfile(userId);
    if (!profile?.frozenAt) return { kind: "not_frozen" };
    // Every check before any write: a refusal changes nothing.
    const { chain, opened } = await userChain(r, userId, at);
    const refusal = chainRefusal(chain, at);
    if (refusal.length > 0) return { kind: "refused", lines: refusal, opened };
    const held = await r.recovery.attemptSummariesOf(userId, HELD);
    const heldIds = new Set(held.map((a) => a.id));
    const foreign = i.release.find((id) => !heldIds.has(id));
    if (foreign !== undefined) return { kind: "refused", lines: [`${foreign} is not a held recovery of user ${userId}`], opened };
    await r.accounts.setFrozen(userId, null);
    let closed = 0;
    for (const c of await r.compliance.openCasesOf(userId)) {
      if (c.kind === "not_me" && (await r.compliance.closeCase(c.id, actor.actor, note, at))) closed++;
    }
    await r.compliance.audit(auditRow(actor, { at, action: "unfreeze", subjectId: userId, note }));
    let released = 0;
    let ended = 0;
    const skipped: string[] = [];
    for (const a of held) {
      if (i.release.includes(a.id)) {
        // Under the user-row lock nothing else moves it: false means ops released it before (recovery:release).
        if (await r.recovery.releaseAttempt(a.id, at)) {
          released++;
          await r.compliance.audit(auditRow(actor, { at, action: "unfreeze:release-recovery", subjectId: a.id, note }));
        } else {
          skipped.push(a.id);
        }
      } else if (await r.recovery.advanceAttempt(a.id, HELD, { step: "dead" })) {
        ended++;
      }
    }
    await tellUnfrozen(r, userId, at);
    return { kind: "done", closed, released, skipped, ended, held };
  });
  // The refused check still opened sealed contacts: that read is audited, in its own transaction (m4).
  if (done.kind === "refused" && done.opened) await deps.uow.run((r) => auditRead(r, at, actor, userId, note));
  return done;
}

/**
 * Why `releaseRecovery` changed nothing: a reason for callers to word in their own voice, and the CLI's line
 * (`message`, which names steps, holds and commands).
 */
export type ReleaseRefusal = {
  reason: "unknown" | "not_waiting" | "already_released" | "too_old" | "frozen" | "not_held" | "not_released";
  message: string;
};

/**
 * Lifts the 30-day hold after "It wasn't me" from one recovery, in one transaction under the user-row lock (as
 * `finishRecovery` takes it): sets the attempt's `released_at` and audits `recovery:release`. No freeze is needed or
 * changed. Answers why it refused (changing nothing), or null: an unknown attempt or one with no user; one not at
 * `awaiting_review`; one already released; one older than `RECOVERY_AWAITING_MAX_MS`; one on a frozen account; one
 * not held after "It wasn't me".
 */
export async function releaseRecovery(deps: UnfreezeDeps, i: { attemptId: string; actor: AuditActor; note: string }): Promise<null | ReleaseRefusal> {
  const at = deps.clock.now();
  const { attemptId } = i;
  const no = (reason: ReleaseRefusal["reason"], message: string): ReleaseRefusal => ({ reason, message });
  return deps.uow.run(async (r): Promise<ReleaseRefusal | null> => {
    const seen = await r.recovery.attemptById(attemptId);
    if (!seen || seen.userId === null) return no("unknown", `no recovery ${attemptId} of a known user`);
    // The user-row lock first, as finishRecovery takes it, then the attempt read again.
    const frozen = (await r.accounts.lockCashoutProfile(seen.userId))?.frozenAt != null;
    const a = await r.recovery.attemptById(attemptId);
    if (!a || a.userId === null) return no("unknown", `no recovery ${attemptId} of a known user`);
    if (a.step !== "awaiting_review") return no("not_waiting", `recovery ${a.id} is ${a.step}: only one held at awaiting_review can be released`);
    if (a.releasedAt !== null) return no("already_released", `recovery ${a.id} was already released at ${iso(a.releasedAt)}`);
    if (at.getTime() - a.createdAt.getTime() > RECOVERY_AWAITING_MAX_MS) return no("too_old", `recovery ${a.id} is older than 7 days: the sweep ends it, and the person starts again`);
    if (frozen) return no("frozen", `user ${a.userId} is frozen: use pnpm ops:unfreeze <username> --release-recovery ${a.id}`);
    const ttl = (await r.config.effective("risk_settings", at)).value.notMeTokenTtlSeconds;
    const holds = await recoveryHolds(r, { id: a.id, userId: a.userId, releasedAt: a.releasedAt }, { frozen, now: at, notMeTtlSeconds: ttl });
    if (!holds.includes("after_not_me")) return no("not_held", `recovery ${a.id} is not held after "It wasn't me" (holds: ${holds.join(", ") || "none"}); nothing to release`);
    if (!(await r.recovery.releaseAttempt(a.id, at))) return no("not_released", `recovery ${a.id} could not be released`);
    await r.compliance.audit(auditRow(i.actor, { at, action: "recovery:release", subjectId: a.id, note: i.note }));
    return null;
  });
}

/**
 * What the founder reads before confirming contacts, masked: the account's current contacts and each chain change's
 * snapshot, and, when the change to keep (`snapshotOf`) is not in the chain, a line saying `confirmContacts` would
 * refuse it (ids only). It opens sealed contacts, so the read is audited (`contacts:read`, subject the user) in its
 * transaction. Not `contacts:confirm:read`: `audited("contacts:confirm", …)` would take that for a confirm.
 */
export async function confirmContactsRead(deps: UnfreezeDeps, i: { userId: string; actor: AuditActor; note: string; snapshotOf?: string }): Promise<string[]> {
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    await r.compliance.audit(auditRow(i.actor, { at: now, action: "contacts:read", subjectId: i.userId, note: i.note }));
    const { chain } = await userChain(r, i.userId, now);
    const lines = [
      `current contacts: ${contactsLine(await r.accounts.contactsOf(i.userId))}`,
      ...chain.chain.map((c) => `snapshot of change ${c.id} made ${iso(c.createdAt)}: ${contactsLine(c.oldContacts)}`),
    ];
    if (i.snapshotOf !== undefined && !chain.chain.some((c) => c.id === i.snapshotOf)) lines.push(`change ${i.snapshotOf} is not in the chain; --yes would refuse`);
    return lines;
  });
}

/** The most characters an audit note holds. */
const NOTE_MAX = 500;

/** Raised inside the confirming transaction so everything it wrote rolls back. */
class ContactTaken extends Error {
  constructor() {
    super("a snapshot contact belongs to another user");
  }
}

export type ConfirmContactsResult =
  | { kind: "done"; revoked: number; undone: number; ended: number }
  | { kind: "refused"; reason: "not_frozen" | "not_in_chain" | "contact_taken" };

/**
 * The founder's way out of a chain no press can clean (an out-of-order press, an expired link): after calling the
 * owner, keep one chain change's snapshot (`snapshotOf`) or the account's current contacts, and unfreeze. In one
 * transaction under the user-row lock: restores the snapshot (a contact another user holds now rolls everything back:
 * `contact_taken`), revokes every session, marks each live chain change undone, ends the held recoveries, clears the
 * freeze, closes the open `not_me` cases, and audits `contacts:confirm` (the change kept, or `current`) then
 * `unfreeze`, whose row resets the next chain check's `since`. A refusal changes nothing; when it opened the user's
 * changes, that read is audited (`unfreeze:read-contacts`) in its own transaction.
 */
export async function confirmContacts(
  deps: UnfreezeDeps,
  i: { userId: string; keep: { snapshotOf: string } | "current"; actor: AuditActor; note: string },
): Promise<ConfirmContactsResult> {
  const at = deps.clock.now();
  const { userId, actor, note, keep } = i;
  const read = { opened: false };
  let out: ConfirmContactsResult;
  try {
    out = await deps.uow.run(async (r): Promise<ConfirmContactsResult> => {
      const profile = await r.accounts.lockCashoutProfile(userId);
      if (!profile?.frozenAt) return { kind: "refused", reason: "not_frozen" };
      const { chain, opened } = await userChain(r, userId, at);
      read.opened = opened;
      let kept = "current";
      if (keep !== "current") {
        const change = chain.chain.find((c) => c.id === keep.snapshotOf);
        if (!change) return { kind: "refused", reason: "not_in_chain" };
        // Before revoking the sessions, so a sign-in in flight is waited for (see `replaceContact`).
        if ((await r.accounts.restoreContacts(userId, change.oldContacts)).length > 0) throw new ContactTaken();
        kept = change.id;
      }
      const revoked = await r.accounts.revokeAllSessions(userId, at);
      let undone = 0;
      for (const c of chain.live) if (await r.recovery.markUndone(c.id, at)) undone++;
      let ended = 0;
      for (const a of await r.recovery.attemptSummariesOf(userId, HELD)) if (await r.recovery.advanceAttempt(a.id, HELD, { step: "dead" })) ended++;
      await r.accounts.setFrozen(userId, null);
      for (const c of await r.compliance.openCasesOf(userId)) if (c.kind === "not_me") await r.compliance.closeCase(c.id, actor.actor, note, at);
      // The change kept, then the reason, cut so the whole note stays within NOTE_MAX.
      const prefix = `kept ${kept}: `;
      await r.compliance.audit(auditRow(actor, { at, action: "contacts:confirm", subjectId: userId, note: `${prefix}${note.slice(0, NOTE_MAX - prefix.length)}` }));
      await r.compliance.audit(auditRow(actor, { at, action: "unfreeze", subjectId: userId, note }));
      await tellUnfrozen(r, userId, at);
      return { kind: "done", revoked, undone, ended };
    });
  } catch (e) {
    if (!(e instanceof ContactTaken)) throw e;
    out = { kind: "refused", reason: "contact_taken" };
  }
  if (out.kind === "refused" && read.opened) await deps.uow.run((r) => auditRead(r, at, actor, userId, note));
  return out;
}
