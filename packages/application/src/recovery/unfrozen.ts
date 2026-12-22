/**
 * The notice the frozen message promised, "money can leave your account again": when it is queued, and whether it is
 * still true when it is sent. Two holds stop all money leaving an account (`moneyOutBlock`): the freeze itself and a
 * recovery's lock. It is told once for each unfreeze, only when both are gone.
 */
import { moneyOutBlock } from "@settle/domain";
import type { Clock, ContactRef, Repos, UnitOfWork } from "@settle/ports";
import { enqueuePush } from "../notify/pushQueue.js";
import { NOTIFY_SECURITY, type SecurityPayload } from "../notify/securityQueue.js";

/** An attempt waiting longer than this (from its start) is never completed: the sweep moves it to `dead`. */
export const RECOVERY_AWAITING_MAX_MS = 7 * 86_400_000;

/** How soon to look again at an account whose lock has no valid end. */
const NO_END_MS = 86_400_000;
/** How soon to look again while a released recovery, which will lock the account once more, is about to complete. */
const RELEASED_MS = 15 * 60_000;

/** Whether a recovery ops released is still to complete: it will hold money for a day when it does. */
const releasedWaiting = (r: Repos, userId: string, now: Date): Promise<boolean> =>
  r.recovery.releasedWaiting(userId, new Date(now.getTime() - RECOVERY_AWAITING_MAX_MS));

export type UnfrozenState =
  | { kind: "send" }
  /** Untrue for now: look again at `until`. */
  | { kind: "wait"; until: Date }
  /** `held_again`: frozen again. `superseded`: unfrozen again since, which has a notice of its own. */
  | { kind: "skip"; reason: "no_user" | "held_again" | "superseded" };

/** Whether the notice of the unfreeze at `unfrozenAt` is true now, and if not, what becomes of it. */
export async function unfrozenState(r: Repos, userId: string, unfrozenAt: Date, now: Date): Promise<UnfrozenState> {
  const profile = await r.accounts.getCashoutProfile(userId);
  if (!profile) return { kind: "skip", reason: "no_user" };
  const block = moneyOutBlock(profile, now);
  if (block?.code === "ACCOUNT_FROZEN") return { kind: "skip", reason: "held_again" };
  const last = await r.compliance.lastAuditAt("unfreeze", userId);
  if (last !== null && last.getTime() > unfrozenAt.getTime()) return { kind: "skip", reason: "superseded" };
  if (block) return { kind: "wait", until: block.unlockAt ?? new Date(now.getTime() + NO_END_MS) };
  if (await releasedWaiting(r, userId, now)) return { kind: "wait", until: new Date(now.getTime() + RELEASED_MS) };
  return { kind: "send" };
}

/**
 * Queues the notice of the unfreeze at `unfrozenAt` (its audit row's time), by email or SMS and by push, in the
 * caller's transaction: for now, or for the end of a lock still running. Nothing while a released recovery is still to
 * complete: what ends that recovery queues it (`releasedAttemptOver`). The keys name the unfreeze, so it is queued
 * once however many ways lead here. Ids and times only: no reason, case or staff name is in it.
 */
export async function tellUnfrozen(r: Repos, userId: string, unfrozenAt: Date, now: Date): Promise<void> {
  if (await releasedWaiting(r, userId, now)) return;
  const state = await unfrozenState(r, userId, unfrozenAt, now);
  if (state.kind === "skip") return;
  const availableAt = state.kind === "wait" ? state.until : now;
  const payload: SecurityPayload = { template: "account_unfrozen", userId, unfrozenAt: unfrozenAt.toISOString() };
  await r.outbox.enqueue({ topic: NOTIFY_SECURITY, key: `account_unfrozen:${userId}:${unfrozenAt.toISOString()}`, payload, availableAt });
  await enqueuePush(r, { event: "unfrozen", userId, subjectId: unfrozenSubject(userId, unfrozenAt), now, availableAt });
}

/**
 * Called in the transaction that ends a recovery's wait (completed, refused, too old, or sent back for another
 * contact). If ops released it while unfreezing the account, or before, that unfreeze told the person nothing: this does.
 */
export async function releasedAttemptOver(r: Repos, attemptId: string, now: Date): Promise<void> {
  // Read again: an unfreeze may have released it while this transaction waited for its row.
  const a = await r.recovery.attemptById(attemptId);
  if (!a || a.userId === null || a.releasedAt === null) return;
  const unfrozenAt = await r.compliance.lastAuditAt("unfreeze", a.userId);
  // Released after the last unfreeze (`recovery:release`): that unfreeze has had its notice.
  if (unfrozenAt === null || a.releasedAt.getTime() > unfrozenAt.getTime()) return;
  await tellUnfrozen(r, a.userId, unfrozenAt, now);
}

/** The push's subject: the person and the unfreeze. */
const unfrozenSubject = (userId: string, unfrozenAt: Date): string => `${userId}:${unfrozenAt.getTime()}`;
export function unfrozenAtOf(userId: string, subjectId: string): Date | null {
  const ms = subjectId.startsWith(`${userId}:`) ? subjectId.slice(userId.length + 1) : "";
  return /^\d{1,15}$/.test(ms) ? new Date(Number(ms)) : null;
}

/**
 * Who the notice goes to when it is sent: the contacts the account has then, by email, else SMS. `wait`: a hold was
 * added or is still running, so it is not true yet.
 */
export async function unfrozenNotice(
  deps: { uow: UnitOfWork; clock: Clock },
  userId: string,
  unfrozenAt: Date,
): Promise<{ kind: "send"; channel: "email" | "sms"; recipients: ContactRef[] } | Exclude<UnfrozenState, { kind: "send" }>> {
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    const state = await unfrozenState(r, userId, unfrozenAt, now);
    if (state.kind !== "send") return state;
    const recipients = await r.accounts.contactsOf(userId);
    return { kind: "send", channel: recipients.some((c) => c.kind === "email") ? "email" : "sms", recipients };
  });
}
