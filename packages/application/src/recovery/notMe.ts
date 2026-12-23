import { newId, ok, type Outcome } from "@settle/contracts";
import type { Clock, ContactRef, Logger, RecoveryAttemptStep, UnitOfWork } from "@settle/ports";
import { sha256Hex } from "../identity/crypto.js";
import { refuse } from "../payouts/refusal.js";
import { NOTIFY_SECURITY, type SecurityPayload } from "../transfers/withdrawAddresses.js";

/** What "It wasn't me" needs: no provider and no secret (the change is found by the token's hash). */
export type NotMeDeps = { uow: UnitOfWork; clock: Clock; log: Logger };

/** What the not-me page shows first: the link works, it was already pressed, or it has expired (or is unknown). */
export type NotMeStatus = "live" | "used" | "expired";

/**
 * What a press put back: every snapshot contact (`all`), some, with one another user holds now skipped (`partial`),
 * or nothing, because the pressed change is not the latest live one (`none`). Never a contact (pre-flight C18).
 */
export type NotMeRestored = "all" | "partial" | "none";

/** `recover.notme.used`. */
const alreadyUsed = () => refuse("NOT_ME_USED", "This was already handled. Your money is safe.", { state: "used" });
/** `recover.notme.expired`, for an expired or unknown token: it can't say whose money, so it promises nothing. */
const linkExpired = () => refuse("NOT_ME_USED", "This link has expired. If something looks wrong, email support@settleme.cash.", { state: "expired" });

/** Longer than any token we make (43 characters): never hashed, never looked up. */
const TOKEN_MAX = 128;
const tokenHash = (token: unknown): string | null => (typeof token === "string" && token.length > 0 && token.length <= TOKEN_MAX ? sha256Hex(token) : null);

/** The steps of a recovery that is under way (not yet `done` or `dead`; `bank` has no user yet). */
const IN_PROGRESS: readonly RecoveryAttemptStep[] = ["identity", "contact", "verify", "awaiting_review"];

const channelOf = (c: ContactRef): "email" | "sms" => (c.kind === "email" ? "email" : "sms");

/** Raised inside the transaction so everything it wrote rolls back. */
class Stop extends Error {
  constructor(readonly outcome: Outcome<never>) {
    super("stop");
  }
}

/**
 * The not-me page's first paint (pre-flight C17). It changes nothing. An unknown token is `expired`; a token
 * already pressed is `used`, even past its expiry.
 */
export async function notMeStatus(deps: Pick<NotMeDeps, "uow" | "clock">, token: string): Promise<NotMeStatus> {
  const sha = tokenHash(token);
  if (sha === null) return "expired";
  const change = await deps.uow.run((r) => r.recovery.contactChangeByToken(sha));
  if (!change) return "expired";
  if (change.undoneAt !== null) return "used";
  return change.notMeExpiresAt.getTime() <= deps.clock.now().getTime() ? "expired" : "live";
}

/**
 * "It wasn't me" (D13): someone who held the account's contacts before a recovery says they did not make it.
 * One transaction, in this order:
 *  1. the change, by the token's SHA-256 (the token is never stored or logged);
 *  2. the user-row lock (`lockCashoutProfile`), and only then the change again (its snapshot and whether it is
 *     undone) and the user's latest live (not undone) change, newest by id;
 *  3. if this change is that one, the snapshot contacts are restored and the new one removed (`restoreContacts`;
 *     a contact another user holds now is skipped). A token from an older change restores nothing: the contacts
 *     a newer live change made stay, and the older change is only marked undone;
 *  4. every session is revoked, after the contacts;
 *  5. the change is marked undone (already undone: NOT_ME_USED `used`, and it all rolls back), and every recovery
 *     of the user still under way (`identity` to `awaiting_review`) is ended (`dead`);
 *  6. the account is frozen (a freeze already in place keeps its time), and a `not_me` case is opened for ops;
 *  7. `account_frozen` is queued to each channel of the pressed change's old contacts (pre-flight C4), except a
 *     contact another user holds now: one the restore skipped or, on an older change's path, one a plain
 *     (non-locking) read finds held by someone else.
 * For `notMeTokenTtlSeconds` after a press, no recovery of the user completes self-service (`finishRecovery`).
 * The answer is `{ frozen: true, restored }` (`NotMeRestored`), never a contact (pre-flight C18), so the page never
 * says the old details are back when they are not. An unknown or expired token is
 * NOT_ME_USED `expired`, a pressed one NOT_ME_USED `used`, with nothing changed (pre-flight C17). It never calls
 * `findUserIdByContact`, whose FOR SHARE lock would deadlock with the user-row lock taken here. Logs ids only.
 */
export async function notMe(deps: NotMeDeps, i: { token: string }): Promise<Outcome<{ frozen: true; restored: NotMeRestored }>> {
  const sha = tokenHash(i.token);
  if (sha === null) return linkExpired();
  try {
    return await deps.uow.run(async (r) => {
      const now = deps.clock.now();
      const found = await r.recovery.contactChangeByToken(sha);
      if (!found) return linkExpired();
      if (found.undoneAt !== null) return alreadyUsed();
      if (found.notMeExpiresAt.getTime() <= now.getTime()) return linkExpired();
      const userId = found.userId;
      const profile = await r.accounts.lockCashoutProfile(userId);
      // Read again under the lock: a press that committed meanwhile is seen here.
      const change = await r.recovery.contactChangeById(found.id);
      if (!change || change.undoneAt !== null) return alreadyUsed();
      // The latest change that is not undone (an undone newer one, say the attacker's own, does not count).
      const latest = await r.recovery.latestContactChange(userId, { live: true });
      const isLatest = latest?.id === change.id;
      const skipped = isLatest ? await r.accounts.restoreContacts(userId, change.oldContacts) : [];
      const restored: NotMeRestored = !isLatest ? "none" : skipped.length === 0 ? "all" : "partial";
      // Nothing is restored on an older change's path: still, an old contact someone else holds now is never written to.
      const notTheirs = isLatest ? skipped : await r.accounts.kindsHeldByOthers(userId, change.oldContacts);
      const revoked = await r.accounts.revokeAllSessions(userId, now);
      // Whoever changed the contact may have signed in too: every browser is announced the next time.
      await r.identity.forgetDevices(userId, now);
      if (!(await r.recovery.markUndone(change.id, now))) throw new Stop(alreadyUsed());
      // Any recovery in progress is suspect now: it is never completed.
      const endedAttempts = await r.recovery.endAttemptsOf(userId, IN_PROGRESS);
      if (profile?.frozenAt == null) await r.accounts.setFrozen(userId, now);
      const caseId = newId();
      // False is fine: a case for this change is already open.
      const opened = await r.compliance.openCase({ id: caseId, userId, kind: "not_me", subjectId: change.id, openedAt: now });
      // Never to a snapshot contact another user holds now (the restore skipped it, or it was taken since).
      const recipients = change.oldContacts.filter((c) => !notTheirs.includes(c.kind));
      for (const channel of new Set(recipients.map(channelOf))) {
        const payload: SecurityPayload = { template: "account_frozen", changeId: change.id, channel };
        await r.outbox.enqueue({ topic: NOTIFY_SECURITY, key: `account_frozen:${change.id}:${channel}`, payload, availableAt: now });
      }
      deps.log.info("recovery.not_me", { changeId: change.id, ...(opened ? { caseId } : {}), outcome: "frozen", restored, revoked, endedAttempts });
      return ok({ frozen: true as const, restored });
    });
  } catch (e) {
    if (e instanceof Stop) return e.outcome;
    throw e;
  }
}
