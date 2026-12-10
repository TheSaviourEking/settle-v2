import { ok, rejected, type Outcome } from "@settle/contracts";
import type { Clock, Notifier, RandomSource, UnitOfWork } from "@settle/ports";
import { normalizeContact, type Contact } from "./contact.js";
import { codeHmac, hexEqual, sha256Hex } from "./crypto.js";
import { issueSession } from "./issue.js";

export type { Contact } from "./contact.js";

export type IdentityDeps = {
  uow: UnitOfWork;
  clock: Clock;
  random: RandomSource;
  notifier: Notifier;
  pepper: string;
};

const MIN = 60_000;
export const CODE_TTL_MS = 10 * MIN;
export const TICKET_TTL_MS = 30 * MIN;

const CODE_RE = /^\d{6}$/;

export async function requestCode(
  deps: IdentityDeps,
  i: { contact: Contact; ip: string },
): Promise<Outcome<{ sent: true }>> {
  const n = normalizeContact(i.contact);
  if (n.kind !== "ok") return n;
  const contact = n.value;
  const now = deps.clock.now();
  const code = deps.random.digits(6);

  // The limit check and the code insert share one transaction: a rejected request stores nothing.
  const issued = await deps.uow.run(async (r) => {
    const within = await r.identity.consumeRate(
      [
        { bucket: `code:contact:${contact.kind}:${contact.value}`, limit: 3, windowMs: 15 * MIN },
        { bucket: `code:ip:${i.ip}`, limit: 10, windowMs: 60 * MIN },
      ],
      now,
    );
    if (!within) return null;
    return r.identity.insertCode({
      contact,
      codeHmac: codeHmac(deps.pepper, contact, code),
      expiresAt: new Date(now.getTime() + CODE_TTL_MS),
      now,
    });
  });
  if (issued === null) return rejected("RATE_LIMITED", "Too many code requests. Nothing was changed. Try again later.");

  const sent = await deps.notifier.send({
    channel: contact.kind === "email" ? "email" : "sms",
    to: contact.value,
    template: "sign_in_code",
    data: { code },
  });
  if (sent.kind === "ok") return ok({ sent: true });
  // A code nobody received must not stay usable (only this one: an earlier delivered code stays valid),
  // and an outage must not lock the person out: the contact bucket is refunded, the per-IP bucket still counts.
  await deps.uow.run(async (r) => {
    await r.identity.consumeCode(issued, deps.clock.now());
    await r.identity.refundRate(`code:contact:${contact.kind}:${contact.value}`, now);
  });
  // Whatever the reason (rejected or unknown), the person sees one calm failure; the reason stays in the log detail.
  return rejected("PROVIDER_UNAVAILABLE", sent.kind === "rejected" ? `${sent.code}: ${sent.message}` : `unknown: ${sent.evidence}`);
}

export type VerifyResult = { kind: "session"; token: string; userId: string } | { kind: "signup"; ticket: string };

export async function verifyCode(
  deps: IdentityDeps,
  i: { contact: Contact; code: string; ip: string; userAgent: string },
): Promise<Outcome<VerifyResult>> {
  const n = normalizeContact(i.contact);
  if (n.kind !== "ok") return n;
  const contact = n.value;
  const code = i.code.trim();
  if (!CODE_RE.test(code)) return rejected("CODE_INVALID", "Invalid code");
  const now = deps.clock.now();

  // Returning (not throwing) on a wrong code commits the attempt count.
  return deps.uow.run(async (r): Promise<Outcome<VerifyResult>> => {
    const a = await r.identity.takeAttempt(contact, now);
    if (a.status === "expired") return rejected("CODE_EXPIRED", "Code expired");
    if (a.status !== "attempt") return rejected("CODE_INVALID", "Invalid code");
    if (!hexEqual(a.codeHmac, codeHmac(deps.pepper, contact, code))) return rejected("CODE_INVALID", "Invalid code");
    if (!(await r.identity.consumeCodes(contact, a.codeId, now))) return rejected("CODE_INVALID", "Invalid code");

    const userId = await r.identity.findUserIdByContact(contact);
    if (userId) {
      const token = await issueSession(r, deps.random, { userId, userAgent: i.userAgent, now });
      return ok({ kind: "session", token, userId });
    }
    const secret = Buffer.from(deps.random.bytes(32)).toString("base64url");
    await r.identity.createSignupTicket({
      tokenSha256: sha256Hex(secret),
      contact,
      expiresAt: new Date(now.getTime() + TICKET_TTL_MS),
    });
    return ok({ kind: "signup", ticket: secret });
  });
}
