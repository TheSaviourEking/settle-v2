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
 * The token of one sign-in's notice: base64url(HMAC-SHA256(secret, "device:{sessionId}")). The prefix keeps it apart
 * from a contact change's token, which is the same HMAC over a change id.
 */
export const deviceToken = (secret: string, sessionId: string): string => createHmac("sha256", secret).update(`device:${sessionId}`).digest("base64url");

/**
 * Queues the notice for a sign-in on a device new to the account, in the sign-in's own transaction: a push to the
 * person's other devices, and an email. Without the link secret (not allowed in production) no email is queued, as it
 * could not carry its link. The link's hash is already on the session (`openSession`).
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
 * "It wasn't me" for a new sign-in (`POST /v1/not-me/device`). No session: the token is the authority. It names one
 * sign-in, and signs out every live one from that sign-in's browser (for this person only), stops their notifications,
 * and forgets the browser, so signing in from it again is announced again. Other browsers, money and the account are
 * untouched. Nothing left to sign out is NOT_ME_USED `used`; a token that names no sign-in is `expired`. Logs ids only.
 */
export async function notMeDevice(deps: { uow: UnitOfWork; clock: Clock; log: Logger }, i: { token: string }): Promise<Outcome<{ signedOut: true }>> {
  if (i.token.length === 0 || i.token.length > TOKEN_MAX) return notALink();
  return deps.uow.run(async (r) => {
    const named = await r.identity.sessionByNotMe(sha256Hex(i.token));
    if (!named) return notALink();
    // Sign-in holds this row FOR SHARE: one racing the press has either committed, and is signed out below, or waits
    // and then finds the browser forgotten.
    await r.accounts.lockCashoutProfile(named.userId);
    const now = deps.clock.now();
    let ended: string[];
    if (named.deviceSha256 === null) {
      ended = named.expiresAt.getTime() > now.getTime() && (await r.identity.revokeSession(named.sessionId, now)) ? [named.sessionId] : [];
    } else {
      ended = await r.identity.revokeDeviceSessions(named.userId, named.deviceSha256, now);
      await r.identity.forgetDevice(named.userId, named.deviceSha256, now);
    }
    for (const sessionId of ended) await r.push.removeOfSession(sessionId);
    deps.log.info("signin.not_me", { sessionId: named.sessionId, outcome: ended.length > 0 ? "signed_out" : "already_out" });
    return ended.length > 0 ? ok({ signedOut: true as const }) : alreadyOut();
  });
}
