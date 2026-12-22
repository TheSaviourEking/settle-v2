import { newId, ok, type Outcome, type RecoveryStep } from "@settle/contracts";
import type { Clock, ContactRef, Logger, RandomSource, RecoveryAttemptStep, Repos, UnitOfWork } from "@settle/ports";
import { notMeToken } from "../compliance/notices.js";
import { sha256Hex } from "../identity/crypto.js";
import { issueSession } from "../identity/issue.js";
import { refuse } from "../payouts/refusal.js";
import { NOTIFY_SECURITY, type SecurityPayload } from "../transfers/withdrawAddresses.js";
import { RECOVERY_AWAITING_MAX_MS, releasedAttemptOver } from "./unfrozen.js";

export { RECOVERY_AWAITING_MAX_MS };

/** What completing a recovery needs: no provider. The worker and the api run it (never ops: one secret, ATO-2). */
export type CompleteRecoveryDeps = { uow: UnitOfWork; clock: Clock; log: Logger; notMeTokenSecret: string | undefined };

/** The most attempts one sweep pass tries to complete. */
export const RECOVERY_SWEEP_BATCH = 20;

const SAFE = "Your money is safe.";
export const recoveryOff = () => refuse("RECOVERY_OFF", `Account recovery isn't available right now. ${SAFE} Email support@settleme.cash and we'll help you get back in.`);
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
/** Whether the attempt's contact is the one expected (any, when none is). */
const sameContact = (c: ContactRef, expected: ContactRef | undefined): boolean => expected === undefined || (c.kind === expected.kind && c.value === expected.value);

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
 * Whether the user's newest live (not undone) contact change, made by another attempt, is still in its hold
 * period (`hold_until`): then another recovery waits, so at most one recovery change happens per hold period.
 */
async function recentChangeHolds(r: Repos, userId: string, attemptId: string, now: Date): Promise<boolean> {
  const live = await r.recovery.latestContactChange(userId, { live: true });
  return live !== null && live.attemptId !== attemptId && live.holdUntil.getTime() > now.getTime();
}

/**
 * Whether "It wasn't me" was pressed on the user within `ttlSeconds` (`notMeTokenTtlSeconds`): then no recovery
 * completes self-service (the owner contacts support), unless ops released this attempt while unfreezing.
 */
async function pressedRecently(r: Repos, userId: string, a: { releasedAt: Date | null }, now: Date, ttlSeconds: number): Promise<boolean> {
  if (a.releasedAt !== null) return false;
  const undone = await r.recovery.lastUndoneAt(userId);
  return undone !== null && now.getTime() - undone.getTime() < ttlSeconds * 1000;
}

/** Why a recovery that proved identity is held at `awaiting_review` instead of completing. */
export type RecoveryHold = "frozen" | "recent_change" | "after_not_me";

/**
 * Every hold on an attempt of `userId` now, in the order `finishRecovery` checks them (it acts on the first): the
 * account frozen (`frozen`, read by the caller), another attempt's live change still in its hold period, a press of
 * "It wasn't me" within `notMeTtlSeconds` unless ops released this attempt. Empty: nothing holds it. Read only;
 * `ops recovery:held` lists them and `ops recovery:release` lifts only `after_not_me`.
 */
export async function recoveryHolds(
  r: Repos,
  a: { id: string; userId: string; releasedAt: Date | null },
  o: { frozen: boolean; now: Date; notMeTtlSeconds: number },
): Promise<RecoveryHold[]> {
  const holds: RecoveryHold[] = [];
  if (o.frozen) holds.push("frozen");
  if (await recentChangeHolds(r, a.userId, a.id, o.now)) holds.push("recent_change");
  if (await pressedRecently(r, a.userId, a, o.now, o.notMeTtlSeconds)) holds.push("after_not_me");
  return holds;
}

const HELD_EVENT = { frozen: "recovery.held_frozen", recent_change: "recovery.held_recent_change", after_not_me: "recovery.held_after_not_me" } as const;

/**
 * Completes an attempt (D12), with a fresh session for the person when `session` is given (the immediate route).
 * Only an attempt at one of `fromSteps` whose identity is proved, whose new contact was verified (its code
 * consumed) and which started at most `RECOVERY_AWAITING_MAX_MS` ago completes; an older one moves to `dead`.
 * `recoveryVerify` completes from `verify` (the code just consumed there), everyone else only from
 * `awaiting_review`, so the poll can never complete an unverified contact (pre-flight C6). One transaction, in
 * this order:
 *  0. the user-row lock first, then the step (`advanceAttempt` to `done`), then the attempt read again under
 *     that row lock: a contact replaced meanwhile (a new code pending, or with `expectContact` any contact but
 *     the one whose code was entered) rolls it all back. A held attempt moves to `awaiting_review` and nothing
 *     else changes, logged once by attempt id when it is moved there from `verify`:
 *      - a frozen user's (`recovery.held_frozen`): ops unfreeze ends it, or with `--release-recovery <id>` leaves
 *        it for the sweep;
 *      - while the user's last live change is still in its hold period (`recovery.held_recent_change`): the sweep
 *        completes it once the hold has ended;
 *      - within `notMeTokenTtlSeconds` of a press of "It wasn't me" (`recovery.held_after_not_me`), unless ops
 *        released it (`releasedAt`: `ops recovery:release` or `ops unfreeze --release-recovery`). The 7-day bound
 *        does not always end it: an attempt started in the last 7 days of the 30 is held until they end, then
 *        completes on the next sweep while it is still under 7 days old (one older moves to `dead`). Accepted
 *        at that edge: the completion sends the old contacts a fresh "It wasn't me" link with its own 30 days.
 *     One already at `awaiting_review` stays there with nothing written or logged, so a document-route attempt
 *     (at `awaiting_review` since verify, its document approved later) is held without ever being logged as
 *     held; the sweep's own logs count its passes. The age bound still applies;
 *  1. the old-contacts snapshot (`contactsOf`), and the `contact_changes` row with the new contact sealed, its
 *     blind index, `hold_until` and `not_me_token_sha256` (the change id is generated first; D13). False: the
 *     attempt already has a change, so the move to `done` commits (logged `already_changed`) and nothing else;
 *  2. `replaceContact` (false: another user holds it now, so it all rolls back, the attempt goes back to
 *     `contact` and the answer is CONTACT_IN_USE);
 *  3. `extendMoneyOutLock` to now + `recoveryHoldSeconds`;
 *  4. `revokeAllSessions`, after the contact change, so a sign-in in flight is waited for and revoked, and
 *     `forgetDevices`, so the next sign-in from any other browser is announced (step 6 records this one again);
 *  5. `contact_changed` to each old contact's channel and `recovery_complete` to the new one (ids only);
 *  6. with `session`, a new session for the person.
 * However its wait ends, a recovery released by an unfreeze queues that unfreeze's notice (`releasedAttemptOver`).
 * Idempotent per attempt; logs the attempt and change ids only.
 */
export async function finishRecovery(
  deps: CompleteRecoveryDeps,
  attemptId: string,
  opts: {
    fromSteps: readonly RecoveryAttemptStep[];
    /** The contact whose code was entered (verify): nothing else is ever installed. */
    expectContact?: ContactRef;
    session?: { random: RandomSource; userAgent: string; device?: string | undefined };
  },
): Promise<Outcome<{ step: RecoveryStep; session?: string }>> {
  const secret = deps.notMeTokenSecret;
  if (!secret) return recoveryOff();
  const { fromSteps, expectContact, session } = opts;
  const seen = await deps.uow.run((r) => r.recovery.attemptById(attemptId));
  if (!seen) return recoveryExpired();
  const userId = seen.userId;
  // A null user never proves identity, so it never completes.
  if (userId === null || !fromSteps.includes(seen.step)) return ok({ step: answerStep(seen.step) });
  try {
    return await deps.uow.run(async (r) => {
      const now = deps.clock.now();
      if (!(await recoveryOn(r, now, secret))) throw new Stop(recoveryOff());
      const risk = (await r.config.effective("risk_settings", now)).value;
      // The user-row lock first (D12): a sign-in in flight holds it FOR SHARE, so it finishes first.
      const frozen = (await r.accounts.lockCashoutProfile(userId))?.frozenAt != null;
      const before = await r.recovery.attemptById(attemptId);
      if (!before) throw new Stop(recoveryExpired());
      if (!fromSteps.includes(before.step)) return ok({ step: answerStep(before.step) });
      if (now.getTime() - before.createdAt.getTime() > RECOVERY_AWAITING_MAX_MS) {
        // Too old to trust: never completed (the person starts again).
        if (await r.recovery.advanceAttempt(before.id, fromSteps, { step: "dead" })) {
          await releasedAttemptOver(r, before.id, now);
          return ok({ step: "dead" as const });
        }
        return ok({ step: answerStep((await r.recovery.attemptById(before.id))?.step ?? before.step) });
      }
      // Held, changing nothing: a frozen account (someone pressed "It wasn't me", or ops froze it), until ops
      // unfreezes (which ends held attempts unless told to release them); or an account whose last recovery
      // change is still in its hold period (one change per hold, so the owner's not-me link stays the latest).
      const hold = (await recoveryHolds(r, { id: before.id, userId, releasedAt: before.releasedAt }, { frozen, now, notMeTtlSeconds: risk.notMeTokenTtlSeconds }))[0] ?? null;
      // Already held: nothing is written or logged again on later passes.
      if (hold !== null && before.step === "awaiting_review") return ok({ step: "awaiting_review" as const });
      if (!(await r.recovery.advanceAttempt(before.id, fromSteps, { step: hold !== null ? "awaiting_review" : "done" }))) {
        return ok({ step: answerStep((await r.recovery.attemptById(before.id))?.step ?? before.step) });
      }
      // Read again now this transaction holds the row: what it says is what completes (or is held).
      const a = await r.recovery.attemptById(attemptId);
      if (!a || a.newContact === null || a.codeHmac !== null || !sameContact(a.newContact, expectContact) || !(await identityProved(r, a))) {
        throw new Stop(ok({ step: answerStep(before.step) }));
      }
      if (hold !== null) {
        // Nothing changes: no contact, no session revoked, no hold. Identity is proved, so the answer reveals nothing new.
        deps.log.info(HELD_EVENT[hold], { attemptId: a.id });
        return ok({ step: "awaiting_review" as const });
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
      if (!inserted) {
        // The attempt already has its change: it is done, and nothing is changed or sent twice.
        deps.log.warn("recovery.complete", { attemptId: a.id, outcome: "already_changed" });
        await releasedAttemptOver(r, a.id, now);
        return ok({ step: "done" as const });
      }
      if (!(await r.accounts.replaceContact(userId, newContact.kind, newContact.value))) throw new Stop(contactInUse(), true);
      await r.accounts.extendMoneyOutLock(userId, holdUntil);
      const revoked = await r.accounts.revokeAllSessions(userId, now);
      // Before the new session, which records this browser again.
      await r.identity.forgetDevices(userId, now);
      const notices: Array<[SecurityPayload & { changeId: string }, string]> = [];
      for (const channel of new Set(oldContacts.map(channelOf))) notices.push([{ template: "contact_changed", changeId, channel }, `contact_changed:${changeId}:${channel}`]);
      notices.push([{ template: "recovery_complete", changeId, channel: channelOf(newContact) }, `recovery_complete:${changeId}:${channelOf(newContact)}`]);
      for (const [payload, key] of notices) await r.outbox.enqueue({ topic: NOTIFY_SECURITY, key, payload, availableAt: now });
      // After the lock: the "money can leave again" notice an unfreeze left to this recovery waits for its end.
      await releasedAttemptOver(r, a.id, now);
      const token = session ? await issueSession(r, session.random, { userId, userAgent: session.userAgent, device: session.device, now }) : undefined;
      deps.log.info("recovery.complete", { attemptId: a.id, changeId, outcome: "done", revoked });
      return ok({ step: "done" as const, ...(token !== undefined ? { session: token } : {}) });
    });
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    if (e.contactTaken) {
      // The verified contact is someone else's now: the person picks another (the identity pass is kept).
      await deps.uow.run(async (r) => {
        const back = await r.recovery.advanceAttempt(attemptId, fromSteps, { step: "contact", newContact: null, codeHmac: null, codeExpiresAt: null, codeAttempts: 0 });
        // It may never be finished now, and it holds nothing until it is.
        if (back) await releasedAttemptOver(r, attemptId, deps.clock.now());
      });
      deps.log.info("recovery.complete", { attemptId, outcome: "contact_in_use" });
    }
    return e.outcome;
  }
}

/**
 * Completes a recovery whose identity is proved, for the worker (an approved document, and its sweep) and the
 * test route (D12, see `finishRecovery`). It reads the attempt by id, so it runs after the cookie's 30 minutes. An
 * attempt anywhere but `awaiting_review` (at `contact`, say: a document approved before the code was verified)
 * changes nothing and answers its step; `recoveryVerify` completes it then. One waiting longer than
 * `RECOVERY_AWAITING_MAX_MS` moves to `dead` and answers it. Idempotent per attempt.
 * RECOVERY_OFF without the not-me secret or with the flag off; CONTACT_IN_USE if the new contact was taken.
 */
export async function completeRecovery(deps: CompleteRecoveryDeps, attemptId: string): Promise<Outcome<{ step: RecoveryStep }>> {
  const out = await finishRecovery(deps, attemptId, { fromSteps: ["awaiting_review"] });
  return out.kind === "ok" ? ok({ step: out.value.step }) : out;
}

/** How long the sweep leaves out an attempt whose completion threw, before it tries it again. */
export const RECOVERY_SWEEP_RETRY_MS = 15 * 60_000;

/**
 * The worker's retry for completions that failed (Task 6 left this open): every pass, up to `limit` attempts at
 * `awaiting_review` whose identity is proved (`awaitingCompletion`) are completed. The poll reads only pending
 * checks, so a poll-approved document whose completion threw is finished here. Attempts held for a time
 * (`recent_change`, `after_not_me`) are not read until their hold ends, so however many there are, they never
 * keep the others out of a pass. One too old is moved to `dead` (logged `expired`). One failure is logged at error
 * level by attempt id, left out for `RECOVERY_SWEEP_RETRY_MS` (`deferSweep`) so it never holds a slot for good, and
 * the sweep goes on; the answer is false if any threw.
 */
export async function completeAwaitingRecoveries(
  deps: { uow: UnitOfWork; clock: Clock; log: Logger; completeRecovery: (attemptId: string) => Promise<Outcome<unknown>> },
  limit = RECOVERY_SWEEP_BATCH,
): Promise<boolean> {
  const now = deps.clock.now();
  const ids = await deps.uow.run(async (r) => {
    const notMeTtlSeconds = (await r.config.effective("risk_settings", now)).value.notMeTokenTtlSeconds;
    return r.recovery.awaitingCompletion(limit, { now, notMeTtlSeconds, maxAgeMs: RECOVERY_AWAITING_MAX_MS });
  });
  let clean = true;
  for (const attemptId of ids) {
    try {
      const out = await deps.completeRecovery(attemptId);
      if (out.kind !== "ok") deps.log.warn("recovery.sweep", { attemptId, outcome: out.kind === "rejected" ? out.code : out.kind });
      else if (stepOf(out.value) === "dead") deps.log.warn("recovery.sweep", { attemptId, outcome: "expired" });
    } catch (e) {
      deps.log.error("recovery.sweep", { attemptId, outcome: "error", errorName: e instanceof Error ? e.name : "Error" });
      clean = false;
      try {
        await deps.uow.run((r) => r.recovery.deferSweep(attemptId, new Date(deps.clock.now().getTime() + RECOVERY_SWEEP_RETRY_MS)));
      } catch {
        // Logged above; the next pass tries it again.
      }
    }
  }
  return clean;
}

const stepOf = (v: unknown): unknown => (typeof v === "object" && v !== null && "step" in v ? (v as { step: unknown }).step : undefined);
