/**
 * The new-device sign-in notice. A browser is known to an account by the sha256 of its own random `settle_device`
 * cookie. The cookie proves nothing: it never signs anyone in or skips a check, it only decides whether to say so.
 *
 * The notice's link carries a token derived from the session's id (like "It wasn't me" for a contact change). The
 * session keeps only its hash and the outbox only its id, so the token is nowhere but in the message itself.
 */
import { ok, type Outcome } from "@settle/contracts";
import { describeDevice } from "@settle/domain";
import type { Clock, ContactRef, ErrorReporter, Logger, RandomSource, Repos, UnitOfWork } from "@settle/ports";
import { createHmac } from "node:crypto";
import { enqueuePush } from "../notify/pushQueue.js";
import { NOTIFY_SECURITY, type SecurityPayload } from "../notify/securityQueue.js";
import { refuse } from "../payouts/refusal.js";
import { sha256Hex } from "./crypto.js";

const DEVICE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** 32 random bytes: what the `settle_device` cookie holds. */
export const newDeviceToken = (random: RandomSource): string => Buffer.from(random.bytes(32)).toString("base64url");
/** Whether a cookie's value is one of ours. Anything else counts as no cookie. */
export const isDeviceToken = (value: string | undefined): value is string => value !== undefined && DEVICE_TOKEN.test(value);

/**
 * Signs out one session: base64url(HMAC-SHA256(secret, "device:{sessionId}")). The prefix keeps it apart from a
 * contact change's token, which is the same HMAC over a change id.
 */
export const deviceToken = (secret: string, sessionId: string): string => createHmac("sha256", secret).update(`device:${sessionId}`).digest("base64url");

/**
 * Queues the notice for a sign-in on a device new to the account, in the sign-in's own transaction: a push to the
 * person's other devices, and an email. Without the link secret (not allowed in production) no email is queued, as it
 * could not carry its link.
 */
export async function announceSignIn(
  r: Repos,
  deps: { notMeTokenSecret?: string | undefined; logger?: Pick<Logger, "warn"> | undefined },
  n: { userId: string; sessionId: string; now: Date },
): Promise<void> {
  await enqueuePush(r, { event: "new_device", userId: n.userId, subjectId: n.sessionId, now: n.now });
  if (!deps.notMeTokenSecret) {
    deps.logger?.warn("signin.notice_no_secret", { sessionId: n.sessionId });
    return;
  }
  await r.identity.setSessionNotMe(n.sessionId, sha256Hex(deviceToken(deps.notMeTokenSecret, n.sessionId)));
  const payload: SecurityPayload = { template: "new_sign_in", sessionId: n.sessionId, channel: "email" };
  await r.outbox.enqueue({ topic: NOTIFY_SECURITY, key: `new_sign_in:${n.sessionId}`, payload, availableAt: n.now });
}

export type SignInNotice =
  | { ok: true; recipients: ContactRef[]; data: Record<string, string> }
  | { ok: false; reason: "no_session" | "no_secret" | "token_mismatch" };

/**
 * Who the sign-in email goes to and what it says: the account's contacts now, the device as we name it, and when. It is
 * sent even if the session has ended since: the sign-in happened. A token that is not the one the session stored (a
 * worker given another secret) is never sent; it is logged by session id and reported.
 */
export async function signInNotice(
  deps: { uow: UnitOfWork; notMeTokenSecret?: string | undefined; log?: Pick<Logger, "error">; reporter?: ErrorReporter },
  sessionId: string,
): Promise<SignInNotice> {
  const read = await deps.uow.run(async (r) => {
    const session = await r.identity.sessionById(sessionId);
    return session ? { session, contacts: await r.accounts.contactsOf(session.userId) } : null;
  });
  if (!read) return { ok: false, reason: "no_session" };
  if (!deps.notMeTokenSecret) return { ok: false, reason: "no_secret" };
  const token = deviceToken(deps.notMeTokenSecret, sessionId);
  if (sha256Hex(token) !== read.session.notMeSha256) {
    deps.log?.error("signin.notice_token_mismatch", { sessionId });
    deps.reporter?.capture(new Error("not-me token does not match its session"), { topic: "notify.security", sessionId });
    return { ok: false, reason: "token_mismatch" };
  }
  return {
    ok: true,
    recipients: read.contacts,
    data: { device: describeDevice(read.session.userAgent), at: read.session.createdAt.toISOString(), token },
  };
}

/** Longer than any token we make: never hashed, never looked up. */
const TOKEN_MAX = 128;

const alreadyOut = () => refuse("NOT_ME_USED", "That device is already signed out.", { state: "used" });
const notALink = () => refuse("NOT_ME_USED", "This link has expired. If something looks wrong, email support@settleme.cash.", { state: "expired" });

/**
 * "It wasn't me" for one sign-in (`POST /v1/not-me/device`). No session: the token is the authority. Signs out that one
 * session and no other, stops its notifications, and forgets its browser, so signing in from it again is announced
 * again. Money and the account are untouched. A session already over is NOT_ME_USED `used`; a token that names none is
 * `expired`. Logs ids only.
 */
export async function notMeDevice(deps: { uow: UnitOfWork; clock: Clock; log: Logger }, i: { token: string }): Promise<Outcome<{ signedOut: true }>> {
  if (i.token.length === 0 || i.token.length > TOKEN_MAX) return notALink();
  return deps.uow.run(async (r) => {
    const now = deps.clock.now();
    const session = await r.identity.sessionByNotMe(sha256Hex(i.token));
    if (!session) return notALink();
    if (session.expiresAt.getTime() <= now.getTime()) return alreadyOut();
    // False: revoked already, or by a press that committed while this one waited.
    if (!(await r.identity.revokeSession(session.sessionId, now))) return alreadyOut();
    await r.push.removeOfSession(session.sessionId);
    if (session.deviceSha256 !== null) await r.identity.forgetDevice(session.userId, session.deviceSha256);
    deps.log.info("signin.not_me", { sessionId: session.sessionId, outcome: "signed_out" });
    return ok({ signedOut: true as const });
  });
}
