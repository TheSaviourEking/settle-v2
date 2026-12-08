import { newId, ok, type Outcome, type RecoveryStep } from "@settle/contracts";
import type { Clock, ContactRef, Logger, RandomSource, RecoveryAttemptStep, Repos, UnitOfWork } from "@settle/ports";
import { notMeToken } from "../compliance/notices.js";
import { sha256Hex } from "../identity/crypto.js";
import { issueSession } from "../identity/issue.js";
import { refuse } from "../payouts/refusal.js";
import { NOTIFY_SECURITY, type SecurityPayload } from "../transfers/withdrawAddresses.js";

/** What completing a recovery needs: no provider. The worker, ops `kyc:decide` and the api all run it. */
export type CompleteRecoveryDeps = { uow: UnitOfWork; clock: Clock; log: Logger; notMeTokenSecret: string | undefined };

/** The most attempts one sweep pass tries to complete. */
export const RECOVERY_SWEEP_BATCH = 20;

const SAFE = "Your money is safe.";
// COPY: Task 11
export const recoveryOff = () => refuse("RECOVERY_OFF", `Account recovery isn't available right now. ${SAFE} Email support@settleme.cash and we'll help you get back in.`);
// COPY: Task 11
export const recoveryExpired = () => refuse("RECOVERY_EXPIRED", `This recovery has ended. Start again to get back into your account. ${SAFE}`);
export const contactInUse = () => refuse("CONTACT_IN_USE", "This email or phone can't be used. Try another.");

/** `bank` is internal and never answered: the client shows the bank form until the bank step passes. */
export const answerStep = (s: RecoveryAttemptStep): RecoveryStep => (s === "bank" ? "identity" : s);

/** Whether the attempt has proved who the person is: an ID that matched, or a document check that was approved. */
export async function identityProved(r: Repos, a: { identityPassedAt: Date | null; documentCheckId: string | null }): Promise<boolean> {
  if (a.identityPassedAt !== null) return true;
  return a.documentCheckId !== null && (await r.compliance.checkById(a.documentCheckId))?.status === "approved";
}

/** Whether recovery is switched on and can make a not-me link (pre-flight C2). */
export async function recoveryOn(r: Repos, now: Date, secret: string | undefined): Promise<boolean> {
  return Boolean(secret) && (await r.config.effective("feature_flags", now)).value.recoveryEnabled;
}

const channelOf = (c: ContactRef): "email" | "sms" => (c.kind === "email" ? "email" : "sms");

/** Raised inside the completing transaction so everything it wrote rolls back. */
class Stop extends Error {
  constructor(
    readonly outcome: Outcome<{ step: RecoveryStep }>,
    readonly contactTaken = false,
  ) {
    super("stop");
  }
}

/**
 * Completes an attempt (D12), with a fresh session for the person when `session` is given (the immediate route).
 * Only an attempt at `awaiting_review` whose identity is proved and whose new contact was verified completes:
 * `recoveryVerify` moves it there when the code is right, so the poll can never complete an unverified contact
 * (pre-flight C6). One transaction, in this order:
 *  0. the user-row lock first, then the step (`advanceAttempt` from `awaiting_review` to `done`);
 *  1. the old-contacts snapshot (`contactsOf`), and the `contact_changes` row with the new contact sealed, its
 *     blind index, `hold_until` and `not_me_token_sha256` (the change id is generated first; D13). False: the
 *     attempt already completed, and nothing is written;
 *  2. `replaceContact` (false: another user holds it now, so it all rolls back, the attempt goes back to
 *     `contact` and the answer is CONTACT_IN_USE);
 *  3. `extendMoneyOutLock` to now + `recoveryHoldSeconds`;
 *  4. `revokeAllSessions`, after the contact change, so a sign-in in flight is waited for and revoked;
 *  5. `contact_changed` to each old contact's channel and `recovery_complete` to the new one (ids only);
 *  6. with `session`, a new session for the person.
 * Idempotent per attempt; logs the attempt and change ids only.
 */
export async function finishRecovery(
  deps: CompleteRecoveryDeps,
  attemptId: string,
  session?: { random: RandomSource; userAgent: string },
): Promise<Outcome<{ step: RecoveryStep; session?: string }>> {
  const secret = deps.notMeTokenSecret;
  if (!secret) return recoveryOff();
  const seen = await deps.uow.run((r) => r.recovery.attemptById(attemptId));
  if (!seen) return recoveryExpired();
  const userId = seen.userId;
  // A null user never proves identity, so it never completes.
  if (userId === null || seen.step !== "awaiting_review") return ok({ step: answerStep(seen.step) });
  try {
    return await deps.uow.run(async (r) => {
      const now = deps.clock.now();
      if (!(await recoveryOn(r, now, secret))) throw new Stop(recoveryOff());
      const risk = (await r.config.effective("risk_settings", now)).value;
      // The user-row lock first (D12): a sign-in in flight holds it FOR SHARE, so it finishes first.
      await r.accounts.lockCashoutProfile(userId);
      const a = await r.recovery.attemptById(attemptId);
      if (!a) throw new Stop(recoveryExpired());
      if (a.step !== "awaiting_review" || a.newContact === null || !(await identityProved(r, a))) return ok({ step: answerStep(a.step) });
      if (!(await r.recovery.advanceAttempt(a.id, "awaiting_review", { step: "done" }))) {
        return ok({ step: answerStep((await r.recovery.attemptById(a.id))?.step ?? a.step) });
      }
      const newContact = a.newContact;
      const oldContacts = await r.accounts.contactsOf(userId);
      const changeId = newId();
      const holdUntil = new Date(now.getTime() + risk.recoveryHoldSeconds * 1000);
      const inserted = await r.recovery.insertContactChange({
        id: changeId,
        userId,
        attemptId: a.id,
        oldContacts,
        newContact,
        notMeTokenSha256: sha256Hex(notMeToken(secret, changeId)),
        notMeExpiresAt: new Date(now.getTime() + risk.notMeTokenTtlSeconds * 1000),
        holdUntil,
        createdAt: now,
      });
      if (!inserted) throw new Stop(ok({ step: "done" }));
      if (!(await r.accounts.replaceContact(userId, newContact.kind, newContact.value))) throw new Stop(contactInUse(), true);
      await r.accounts.extendMoneyOutLock(userId, holdUntil);
      const revoked = await r.accounts.revokeAllSessions(userId, now);
      const notices: Array<[SecurityPayload & { changeId: string }, string]> = [];
      for (const channel of new Set(oldContacts.map(channelOf))) notices.push([{ template: "contact_changed", changeId, channel }, `contact_changed:${changeId}:${channel}`]);
      notices.push([{ template: "recovery_complete", changeId, channel: channelOf(newContact) }, `recovery_complete:${changeId}:${channelOf(newContact)}`]);
      for (const [payload, key] of notices) await r.outbox.enqueue({ topic: NOTIFY_SECURITY, key, payload, availableAt: now });
      const token = session ? await issueSession(r, session.random, { userId, userAgent: session.userAgent, now }) : undefined;
      deps.log.info("recovery.complete", { attemptId: a.id, changeId, outcome: "done", revoked });
      return ok({ step: "done" as const, ...(token !== undefined ? { session: token } : {}) });
    });
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    if (e.contactTaken) {
      // The verified contact is someone else's now: the person picks another (the identity pass is kept).
      await deps.uow.run((r) => r.recovery.advanceAttempt(attemptId, "awaiting_review", { step: "contact", newContact: null, codeHmac: null, codeExpiresAt: null, codeAttempts: 0 }));
      deps.log.info("recovery.complete", { attemptId, outcome: "contact_in_use" });
    }
    return e.outcome;
  }
}

/**
 * Completes a recovery whose identity is proved, for the worker (an approved document), ops `kyc:decide` and the
 * test route (D12, see `finishRecovery`). It reads the attempt by id, so it runs after the cookie's 30 minutes. An
 * attempt anywhere but `awaiting_review` (at `contact`, say: a document approved before the code was verified)
 * changes nothing and answers its step; `recoveryVerify` completes it then. Idempotent per attempt.
 * RECOVERY_OFF without the not-me secret or with the flag off; CONTACT_IN_USE if the new contact was taken.
 */
export async function completeRecovery(deps: CompleteRecoveryDeps, attemptId: string): Promise<Outcome<{ step: RecoveryStep }>> {
  const out = await finishRecovery(deps, attemptId);
  return out.kind === "ok" ? ok({ step: out.value.step }) : out;
}

/**
 * The worker's retry for completions that failed (Task 6 left this open): every pass, up to `limit` attempts at
 * `awaiting_review` whose identity is proved (`awaitingCompletion`) are completed. The poll reads only pending
 * checks, so a poll-approved document whose completion threw is finished here. One failure is logged by attempt
 * id and the sweep goes on; the answer is false if any threw.
 */
export async function completeAwaitingRecoveries(
  deps: { uow: UnitOfWork; log: Logger; completeRecovery: (attemptId: string) => Promise<Outcome<unknown>> },
  limit = RECOVERY_SWEEP_BATCH,
): Promise<boolean> {
  const ids = await deps.uow.run((r) => r.recovery.awaitingCompletion(limit));
  let clean = true;
  for (const attemptId of ids) {
    try {
      const out = await deps.completeRecovery(attemptId);
      if (out.kind !== "ok") deps.log.warn("recovery.sweep", { attemptId, outcome: out.kind === "rejected" ? out.code : out.kind });
    } catch (e) {
      deps.log.error("recovery.sweep", { attemptId, outcome: "error", errorName: e instanceof Error ? e.name : "Error" });
      clean = false;
    }
  }
  return clean;
}
