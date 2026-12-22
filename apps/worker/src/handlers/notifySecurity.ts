import { CONTACT_CHANGE_TEMPLATES, contactChangeNotice, signInNotice, unfrozenNotice, withdrawAddressNotice, type ContactChangeTemplate, type SecurityPayload } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { OUTBOX_MAX_DEFER_MS, type ContactRef } from "@settle/ports";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { afterSend } from "./afterSend.js";
import { NOTIFY_MAX_ATTEMPTS } from "./notifyPaymentReceived.js";

/**
 * Retries for the recovery notices (`contact_changed`, `recovery_complete`, `account_frozen`), `account_unfrozen` and `new_sign_in`. With the outbox's
 * backoff (doubling, capped at 15 minutes) 20 attempts span about three hours, so a mail outage or a worker
 * missing its secret is ridden out rather than dropped; a notice that still dies alerts a person
 * (`notifySecurityDead`). `withdraw_address_added` keeps the notices' usual budget.
 */
export const SECURITY_RECOVERY_MAX_ATTEMPTS = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const isChangeTemplate = (v: unknown): v is ContactChangeTemplate => CONTACT_CHANGE_TEMPLATES.some((t) => t === v);

function parse(payload: unknown): SecurityPayload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (p["template"] === "account_unfrozen") {
    const unfrozenAt = p["unfrozenAt"];
    return isUuid(p["userId"]) && typeof unfrozenAt === "string" && !Number.isNaN(Date.parse(unfrozenAt)) ? { template: "account_unfrozen", userId: p["userId"], unfrozenAt } : null;
  }
  const channel = p["channel"];
  if (channel !== "email" && channel !== "sms") return null;
  const template = p["template"];
  if (template === "withdraw_address_added") {
    return isUuid(p["userId"]) && isUuid(p["addressId"]) ? { template, userId: p["userId"], addressId: p["addressId"], channel } : null;
  }
  if (template === "new_sign_in") return channel === "email" && isUuid(p["sessionId"]) ? { template, sessionId: p["sessionId"], channel } : null;
  return isChangeTemplate(template) && isUuid(p["changeId"]) ? { template, changeId: p["changeId"], channel } : null;
}

/** `channel`: chosen now, for a notice whose message names none. */
type Notice = { to: ContactRef[]; data: Record<string, string>; channel?: "email" | "sms" };

/** Who the notice goes to and what it says, or the action that ends the message without sending. */
async function noticeFor(deps: WorkerDeps, msg: OutboxMessage, n: SecurityPayload): Promise<Notice | Action> {
  if (n.template === "withdraw_address_added") {
    const data = await withdrawAddressNotice(deps, n.userId, n.addressId);
    if (!data) return failWith("withdraw address not found", 1);
    return { to: await deps.uow.run((r) => r.accounts.contactsOf(n.userId)), data };
  }
  if (n.template === "account_unfrozen") {
    const notice = await unfrozenNotice(deps, n.userId, new Date(n.unfrozenAt));
    if (notice.kind === "send") return { to: notice.recipients, data: {}, channel: notice.channel };
    if (notice.kind === "wait") {
      // A hold still running, or one added since: this same message waits for its end, with no attempt counted.
      const ms = notice.until.getTime() - deps.clock.now().getTime();
      return { do: "defer", delayMs: Math.min(Math.max(ms, 1_000), OUTBOX_MAX_DEFER_MS) };
    }
    if (notice.reason === "no_user") return failWith("user not found", 1);
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: notice.reason });
    return complete;
  }
  if (n.template === "new_sign_in") {
    const notice = await signInNotice(deps, n.sessionId);
    if (notice.ok) return { to: notice.recipients, data: notice.data };
    if (notice.reason === "no_session") return failWith("session not found", 1);
    // Like the not-me notice below: never sent without a link that works, and retried while the worker is fixed.
    if (notice.reason === "no_secret") deps.log.error("notify.security_no_secret", { topic: "notify.security", sessionId: n.sessionId });
    return failWith(notice.reason === "no_secret" ? "NOT_ME_TOKEN_SECRET is not set" : "not-me token does not match its session", SECURITY_RECOVERY_MAX_ATTEMPTS);
  }
  const notice = await contactChangeNotice(deps, n.template, n.changeId);
  if (notice.ok) return { to: notice.recipients, data: notice.data };
  if (notice.reason === "no_change") return failWith("contact change not found", 1);
  // Logged and reported by `contactChangeNotice`. Retried like a missing secret: a worker given the wrong secret
  // can be fixed within the budget, and when it dies `notifySecurityDead` alerts a person.
  if (notice.reason === "token_mismatch") return failWith("not-me token does not match its change", SECURITY_RECOVERY_MAX_ATTEMPTS);
  // A not-me notice without its link would leave the owner unable to stop the change: never send it bare.
  // Retried for hours, so fixing the worker's environment within that time still sends it; when it dies,
  // `notifySecurityDead` alerts a person.
  deps.log.error("notify.security_no_secret", { topic: "notify.security", changeId: n.changeId });
  return failWith("NOT_ME_TOKEN_SECRET is not set", SECURITY_RECOVERY_MAX_ATTEMPTS);
}

/** The retry budget of one security message: long for the recovery notices, the usual one otherwise. */
export function securityMaxAttempts(msg: OutboxMessage): number {
  const template = (msg.payload as Record<string, unknown> | null)?.["template"];
  return isChangeTemplate(template) || template === "new_sign_in" || template === "account_unfrozen" ? SECURITY_RECOVERY_MAX_ATTEMPTS : NOTIFY_MAX_ATTEMPTS;
}

/**
 * A recovery notice that died means someone was never told their sign-in details changed (or that recovery
 * finished, or the account froze or was unfrozen, or their account was opened on a new device): alert a person, with the
 * topic, the template and the change, session or user id only.
 */
export async function notifySecurityDead(deps: WorkerDeps, msg: OutboxMessage): Promise<void> {
  const n = parse(msg.payload);
  if (!n || n.template === "withdraw_address_added") return;
  const subject = n.template === "new_sign_in" ? { sessionId: n.sessionId } : n.template === "account_unfrozen" ? { userId: n.userId } : { changeId: n.changeId };
  deps.reporter.capture(new Error("security notice dead-lettered"), { topic: "notify.security", template: n.template, ...subject });
}

/**
 * A security notice, on one channel (the use case queues one message per channel, so a retry of one never
 * repeats the other). Security mail goes by email and SMS, to whichever the recipients have; a channel with no
 * contact completes without sending. Recipients:
 *  - `withdraw_address_added`: the account's current contacts. The address is named by a shortened form only,
 *    and in the email by its label too.
 *  - `contact_changed`, `account_frozen`: the contacts the recovery replaced, from the change's own snapshot.
 *    `contact_changed` carries the not-me link, its token derived here from the change id (D13).
 *  - `recovery_complete`: the change's new contact.
 *  - `account_unfrozen`: the account's current contacts, by email, else SMS. It waits while a lock still holds money;
 *    nothing if the account is frozen again, or was unfrozen again since (that has a notice of its own).
 *  - `new_sign_in` (email only): the account's current contacts, with the link that signs that device out.
 * Nothing about the person, the address, a contact or a token is logged. Notifier outcomes are handled like the
 * other notices.
 */
export async function notifySecurity(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const n = parse(msg.payload);
  if (!n) return failWith("malformed notify.security payload", 1);
  const notice = await noticeFor(deps, msg, n);
  if ("do" in notice) return notice;
  const channel = "channel" in n ? n.channel : (notice.channel ?? "email");
  const kind = channel === "email" ? "email" : "phone";
  const to = notice.to.filter((c) => c.kind === kind);
  if (to.length === 0) {
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: `no_${kind}` });
    return complete;
  }
  // Every contact of this kind: a snapshot may hold more than one. A retry after an unknown outcome or an unavailable
  // sender may repeat one already sent; for a security notice that is better than one never sent.
  let retry: Action | undefined;
  for (const contact of to) {
    const sent = await deps.notifier.send({ channel, to: contact.value, template: n.template, data: notice.data });
    const next = afterSend(deps, msg, sent, securityMaxAttempts(msg));
    if (next.do === "fail") retry = next;
  }
  return retry ?? complete;
}
