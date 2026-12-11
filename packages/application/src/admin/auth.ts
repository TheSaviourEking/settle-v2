import { ADMIN_PERMISSION_KEYS, can, newId, ok, rejected, type AdminActor, type AdminMe, type Outcome } from "@settle/contracts";
import type { Admin, AdminPasskey, AuditRow, ChallengePurpose, Clock, Logger, PasskeyVerifier, RandomSource, Repos, UnitOfWork } from "@settle/ports";
import { createHash } from "node:crypto";
import { checkNote } from "../compliance/notices.js";

/** The console's clocks (D15, D29): a session lasts 12 h and dies after 30 minutes idle; sudo lasts 5 minutes. */
export const ADMIN_SESSION = { absoluteMs: 43_200_000, idleMs: 1_800_000, sudoMs: 300_000, challengeMs: 300_000, inviteMs: 172_800_000 } as const;

/** At most this many rows of each kind go per purge (see `AdminRepo.purgeExpired`). */
export const ADMIN_PURGE_BATCH = 100;

const RP_NAME = "Settle Admin";

export type AdminAuthDeps = {
  uow: UnitOfWork;
  clock: Clock;
  random: RandomSource;
  passkeys: PasskeyVerifier;
  log: Logger;
  /** The WebAuthn RP id (`ADMIN_RP_ID`) and the console's origin (`ADMIN_ORIGIN`). */
  rp: { id: string; origin: string };
};

/** Who is calling a console action: the session's actor (`resolveAdmin`) with the request's id. */
export type AdminCaller = AdminActor & { sudoUntil: Date };

/** The answer to every failed sign-in, whatever failed: a disabled admin and an unknown passkey look the same. */
const SIGNIN_FAILED = "ADMIN_SIGNIN_FAILED";
const signinFailed = <T>(): Outcome<T> => rejected(SIGNIN_FAILED, "That passkey could not sign you in.");
const inviteInvalid = <T>(): Outcome<T> => rejected("ADMIN_INVITE_INVALID", "This invite link has expired or was already used.");

/** A session or invite token: 32 random bytes, base64url. Only its sha256 is stored. */
export const newToken = (random: RandomSource): string => Buffer.from(random.bytes(32)).toString("base64url");
export const tokenSha = (token: string): Uint8Array => new Uint8Array(createHash("sha256").update(token, "utf8").digest());

const later = (at: Date, ms: number): Date => new Date(at.getTime() + ms);

/** `admin:{id}`, the audit actor of a console admin. */
export const actorOf = (adminId: string): string => `admin:${adminId}`;

/** How the session signed in, for the audit's `auth`: the kind of passkey. */
const authOf = (pk: Pick<AdminPasskey, "attachment">): string => `passkey:${pk.attachment ?? "unknown"}`;

/** The audit row of a console admin's action (category TEAM). */
export const teamAudit = (a: Pick<AdminActor, "adminId" | "auth"> & { requestId?: string }, row: Omit<AuditRow, "actor" | "adminId" | "category" | "requestId" | "auth">): AuditRow => ({
  ...row,
  actor: actorOf(a.adminId),
  adminId: a.adminId,
  category: "TEAM",
  ...(a.requestId === undefined ? {} : { requestId: a.requestId }),
  auth: a.auth,
});

export const meOf = (a: Admin, sudoUntil: Date): AdminMe => ({
  id: a.id,
  name: a.name,
  email: a.email,
  role: a.role,
  permissions: ADMIN_PERMISSION_KEYS.filter((p) => can(a.role, p)),
  sudoUntil: sudoUntil.toISOString(),
});

/** The reason an admin gave, checked like the CLI's notes (D17): required, no personal data. */
export function checkReason(raw: string): { note: string } | Outcome<never> {
  const c = checkNote(raw);
  if ("note" in c) return c;
  if (c.error === "pii") return rejected("ADMIN_REASON_PII", "Leave personal details out of the reason. Name things by id.");
  if (c.error === "too_long") return rejected("ADMIN_REASON_REQUIRED", "Keep the reason under 500 characters.");
  return rejected("ADMIN_REASON_REQUIRED", "Say why.");
}

export const sudoLapsed = (a: AdminCaller, now: Date): boolean => a.sudoUntil.getTime() <= now.getTime();
const sudoRequired = <T>(): Outcome<T> => rejected("ADMIN_SUDO_REQUIRED", "Confirm with your passkey first.");

/** The credential id a response names, from its standard `id` field. */
const credentialIdOf = (response: unknown): string | null => {
  const id = (response as { id?: unknown } | null)?.id;
  return typeof id === "string" && id !== "" ? id : null;
};

/** Stores a one-time challenge and purges what can never be used again (nothing else does: the worker cannot). */
async function storeChallenge(r: Repos, now: Date, purpose: ChallengePurpose, challenge: string, adminId: string | null): Promise<string> {
  await r.admin.purgeExpired(now, ADMIN_PURGE_BATCH);
  const id = newId();
  await r.admin.insertChallenge({ id, purpose, challenge, adminId, expiresAt: later(now, ADMIN_SESSION.challengeMs) });
  return id;
}

/** A new session, its sudo at `now` (a sign-in is a passkey check). Returns the token, which is never stored. */
async function openSession(r: Repos, random: RandomSource, now: Date, adminId: string, passkeyId: string, userAgent: string): Promise<string> {
  await r.admin.purgeExpired(now, ADMIN_PURGE_BATCH);
  const token = newToken(random);
  await r.admin.insertSession({
    id: newId(),
    adminId,
    tokenSha256: tokenSha(token),
    passkeyId,
    createdAt: now,
    expiresAt: later(now, ADMIN_SESSION.absoluteMs),
    sudoAt: now,
    userAgent: userAgent.slice(0, 500),
  });
  return token;
}

/**
 * Checks an assertion by a live passkey of an active admin, in the caller's transaction (after its challenge was
 * taken), and records the use. Null on any failure. A counter that does not increase (D14) raises
 * `admin.passkey_counter_regressed` (ids only).
 */
async function assertPasskey(
  deps: AdminAuthDeps,
  r: Repos,
  i: { response: unknown; challenge: string; now: Date; adminId?: string },
): Promise<{ admin: Admin; passkey: AdminPasskey } | null> {
  const credentialId = credentialIdOf(i.response);
  if (credentialId === null) return null;
  const passkey = await r.admin.passkeyByCredential(credentialId);
  if (!passkey || passkey.revokedAt !== null) return null;
  if (i.adminId !== undefined && passkey.adminId !== i.adminId) return null;
  const admin = await r.admin.adminById(passkey.adminId);
  if (!admin || admin.status !== "active") return null;
  const v = await deps.passkeys.verifyAuthentication({
    response: i.response,
    challenge: i.challenge,
    origin: deps.rp.origin,
    rpId: deps.rp.id,
    credential: { id: passkey.credentialId, publicKey: passkey.publicKey, signCount: passkey.signCount },
  });
  const regressed =
    (v.kind === "rejected" && v.code === "COUNTER_REGRESSED") ||
    (v.kind === "ok" && (v.value.signCount > 0 || passkey.signCount > 0) && v.value.signCount <= passkey.signCount);
  if (regressed) {
    deps.log.error("admin.passkey_counter_regressed", { adminId: admin.id, passkeyId: passkey.id });
    return null;
  }
  if (v.kind !== "ok") return null;
  if (v.value.userHandle !== null && v.value.userHandle !== admin.id) return null;
  // Conditional: a concurrent use that stored a counter at or above this one makes it a regression (D14).
  if (!(await r.admin.touchPasskey(passkey.id, v.value.signCount, i.now))) {
    deps.log.error("admin.passkey_counter_regressed", { adminId: admin.id, passkeyId: passkey.id });
    return null;
  }
  return { admin, passkey };
}

// ---- sign-in -------------------------------------------------------------------------------------------

/** Any discoverable passkey of the RP may answer: the passkey names the admin. */
export async function startSignIn(deps: AdminAuthDeps): Promise<{ challengeId: string; options: unknown }> {
  const now = deps.clock.now();
  const { options, challenge } = await deps.passkeys.authenticationOptions({ rpId: deps.rp.id });
  const challengeId = await deps.uow.run((r) => storeChallenge(r, now, "signin", challenge, null));
  return { challengeId, options };
}

/**
 * Signs in with a passkey, in one transaction: takes the challenge (once, whatever follows), checks the assertion and
 * opens a session whose sudo is now, audited `admin:signin`. Every failure is `ADMIN_SIGNIN_FAILED`, the same answer
 * for an unknown credential, a revoked passkey and a disabled admin.
 */
export async function finishSignIn(
  deps: AdminAuthDeps,
  i: { challengeId: string; response: unknown; userAgent: string },
): Promise<Outcome<{ token: string; admin: AdminMe }>> {
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    const ch = await r.admin.takeChallenge(i.challengeId, "signin", now);
    if (!ch) return signinFailed();
    const who = await assertPasskey(deps, r, { response: i.response, challenge: ch.challenge, now });
    if (!who) return signinFailed();
    const token = await openSession(r, deps.random, now, who.admin.id, who.passkey.id, i.userAgent);
    await r.compliance.audit(teamAudit({ adminId: who.admin.id, auth: authOf(who.passkey) }, { at: now, action: "admin:signin", subjectId: who.admin.id, note: null }));
    return ok({ token, admin: meOf(who.admin, later(now, ADMIN_SESSION.sudoMs)) });
  });
}

/**
 * The admin behind a session token, or null. A live session (unrevoked, within 12 h, used in the last 30 minutes;
 * using it moves `lastSeenAt`) of an active admin whose signing passkey is still live. The role and status are read
 * on every call, so disabling an admin or revoking the passkey ends the session at its next request.
 */
export async function resolveAdmin(deps: Pick<AdminAuthDeps, "uow">, token: string, now: Date): Promise<(Omit<AdminActor, "requestId"> & { sudoUntil: Date }) | null> {
  if (!token) return null;
  return deps.uow.run(async (r) => {
    const s = await r.admin.sessionByToken(tokenSha(token), now, ADMIN_SESSION.idleMs);
    if (!s) return null;
    const admin = await r.admin.adminById(s.adminId);
    if (!admin || admin.status !== "active") return null;
    const passkey = (await r.admin.passkeysOf(admin.id)).find((p) => p.id === s.passkeyId);
    if (!passkey) return null;
    return {
      adminId: admin.id,
      role: admin.role,
      name: admin.name,
      sessionId: s.id,
      auth: authOf(passkey),
      sudoUntil: later(s.sudoAt ?? new Date(0), ADMIN_SESSION.sudoMs),
    };
  });
}

/** Ends the caller's session, audited `admin:signout`. */
export async function signOut(deps: Pick<AdminAuthDeps, "uow" | "clock">, a: AdminCaller): Promise<void> {
  const now = deps.clock.now();
  await deps.uow.run(async (r) => {
    if (await r.admin.revokeSession(a.sessionId, now)) {
      await r.compliance.audit(teamAudit(a, { at: now, action: "admin:signout", subjectId: a.adminId, note: null }));
    }
  });
}

// ---- sudo (D15) ----------------------------------------------------------------------------------------

/**
 * A sudo challenge is stored as `{sessionId}:{challenge}`, so it confirms only the session that asked for it: another
 * session of the same admin cannot finish it. `boundTo` gives the challenge back, or null for another session.
 */
const bindToSession = (sessionId: string, challenge: string): string => `${sessionId}:${challenge}`;
function boundTo(sessionId: string, stored: string): string | null {
  const prefix = `${sessionId}:`;
  return stored.startsWith(prefix) ? stored.slice(prefix.length) : null;
}

/** A passkey check for the caller's own passkeys. */
export async function startSudo(deps: AdminAuthDeps, a: AdminCaller): Promise<{ challengeId: string; options: unknown }> {
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    const allow = (await r.admin.passkeysOf(a.adminId)).map((p) => p.credentialId);
    const { options, challenge } = await deps.passkeys.authenticationOptions({ rpId: deps.rp.id, allow });
    return { challengeId: await storeChallenge(r, now, "sudo", bindToSession(a.sessionId, challenge), a.adminId), options };
  });
}

/** Confirms with one of the caller's passkeys: the session's sudo is now (`sudo_at`), audited `admin:sudo`. */
export async function finishSudo(deps: AdminAuthDeps, a: AdminCaller, i: { challengeId: string; response: unknown }): Promise<Outcome<{ sudoUntil: Date }>> {
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    const ch = await r.admin.takeChallenge(i.challengeId, "sudo", now);
    const challenge = ch && ch.adminId === a.adminId ? boundTo(a.sessionId, ch.challenge) : null;
    if (challenge === null) return signinFailed();
    const who = await assertPasskey(deps, r, { response: i.response, challenge, now, adminId: a.adminId });
    if (!who) return signinFailed();
    if (!(await r.admin.setSudo(a.sessionId, now))) return signinFailed();
    await r.compliance.audit(teamAudit(a, { at: now, action: "admin:sudo", subjectId: a.adminId, note: null }));
    return ok({ sudoUntil: later(now, ADMIN_SESSION.sudoMs) });
  });
}

// ---- joining (D29) -------------------------------------------------------------------------------------

/** Who invited them: the inviting admin's name, or "Settle" for the CLI's invite. */
async function inviterOf(r: Repos, a: Admin): Promise<string> {
  const by = a.invitedBy === null ? null : await r.admin.adminById(a.invitedBy);
  return by?.name ?? "Settle";
}

const passkeyName = (attachment: "platform" | "cross-platform" | null): string =>
  attachment === "platform" ? "Passkey on this device" : attachment === "cross-platform" ? "Security key or phone" : "Passkey";

/**
 * Opens an invite link (unused, within 48 hours, for an admin still `invited`) and starts registering the invitee's
 * passkey. Spends nothing.
 */
export async function startJoin(
  deps: AdminAuthDeps,
  token: string,
): Promise<Outcome<{ name: string; role: Admin["role"]; inviter: string; challengeId: string; options: unknown }>> {
  const now = deps.clock.now();
  if (!token) return inviteInvalid();
  return deps.uow.run(async (r) => {
    const inv = await r.admin.inviteByToken(tokenSha(token), now);
    const admin = inv ? await r.admin.adminById(inv.adminId) : null;
    // Only an invited admin joins: an active one never joins again (a lost passkey is a disable and a re-invite).
    if (!admin || admin.status !== "invited") return inviteInvalid();
    const exclude = (await r.admin.passkeysOf(admin.id)).map((p) => p.credentialId);
    const { options, challenge } = await deps.passkeys.registrationOptions({
      rpId: deps.rp.id,
      rpName: RP_NAME,
      user: { id: admin.id, name: admin.email, displayName: admin.name },
      exclude,
    });
    const challengeId = await storeChallenge(r, now, "join", challenge, admin.id);
    return ok({ name: admin.name, role: admin.role, inviter: await inviterOf(r, admin), challengeId, options });
  });
}

/** Raised inside a transaction to roll it back. */
class Rollback extends Error {
  constructor(readonly outcome: Outcome<never>) {
    super("rolled back");
  }
}

/**
 * Joins with an invite, in one transaction: stores the passkey, marks the admin `active`, uses the invite (once) and
 * opens a session (sudo now), audited `admin:join`. A passkey that does not verify spends the challenge, not the
 * invite.
 */
export async function finishJoin(
  deps: AdminAuthDeps,
  i: { token: string; challengeId: string; response: unknown; userAgent: string },
): Promise<Outcome<{ token: string; admin: AdminMe }>> {
  const now = deps.clock.now();
  if (!i.token) return inviteInvalid();
  const sha = tokenSha(i.token);
  try {
    return await deps.uow.run(async (r) => {
      const ch = await r.admin.takeChallenge(i.challengeId, "join", now);
      const inv = await r.admin.inviteByToken(sha, now);
      if (!ch || !inv || ch.adminId !== inv.adminId) return inviteInvalid();
      const admin = await r.admin.adminById(inv.adminId);
      if (!admin || admin.status !== "invited") return inviteInvalid();
      const v = await deps.passkeys.verifyRegistration({ response: i.response, challenge: ch.challenge, origin: deps.rp.origin, rpId: deps.rp.id });
      if (v.kind !== "ok") return signinFailed();
      if (!(await r.admin.useInvite(sha, now))) return inviteInvalid();
      const passkeyId = newId();
      const stored = await r.admin.insertPasskey({ id: passkeyId, adminId: admin.id, ...v.value, name: passkeyName(v.value.attachment), createdAt: now });
      if (!stored) throw new Rollback(signinFailed());
      await r.admin.setStatus(admin.id, "active");
      const token = await openSession(r, deps.random, now, admin.id, passkeyId, i.userAgent);
      await r.compliance.audit(teamAudit({ adminId: admin.id, auth: authOf(v.value) }, { at: now, action: "admin:join", subjectId: admin.id, note: null, after: "active" }));
      return ok({ token, admin: meOf({ ...admin, status: "active" }, later(now, ADMIN_SESSION.sudoMs)) });
    });
  } catch (e) {
    if (e instanceof Rollback) return e.outcome;
    throw e;
  }
}

// ---- the caller's own passkeys (sudo) ------------------------------------------------------------------

/** Gate of the passkey calls: `passkeys.own` and sudo. */
function ownPasskeyGate(a: AdminCaller, now: Date): Outcome<never> | null {
  if (!can(a.role, "passkeys.own")) return rejected("ADMIN_FORBIDDEN", "You cannot do that.");
  if (sudoLapsed(a, now)) return sudoRequired();
  return null;
}

/** Starts registering another passkey for the caller (sudo). */
export async function startAddPasskey(deps: AdminAuthDeps, a: AdminCaller): Promise<Outcome<{ challengeId: string; options: unknown }>> {
  const now = deps.clock.now();
  const gate = ownPasskeyGate(a, now);
  if (gate) return gate;
  return deps.uow.run(async (r) => {
    const admin = await r.admin.adminById(a.adminId);
    if (!admin || admin.status !== "active") return rejected("ADMIN_FORBIDDEN", "You cannot do that.");
    const exclude = (await r.admin.passkeysOf(admin.id)).map((p) => p.credentialId);
    const { options, challenge } = await deps.passkeys.registrationOptions({
      rpId: deps.rp.id,
      rpName: RP_NAME,
      user: { id: admin.id, name: admin.email, displayName: admin.name },
      exclude,
    });
    return ok({ challengeId: await storeChallenge(r, now, "add_passkey", challenge, admin.id), options });
  });
}

/** Stores the caller's new passkey (sudo), audited `admin:passkey:add`. */
export async function finishAddPasskey(
  deps: AdminAuthDeps,
  a: AdminCaller,
  i: { challengeId: string; response: unknown; name?: string },
): Promise<Outcome<{ passkeyId: string }>> {
  const now = deps.clock.now();
  const gate = ownPasskeyGate(a, now);
  if (gate) return gate;
  return deps.uow.run(async (r) => {
    const ch = await r.admin.takeChallenge(i.challengeId, "add_passkey", now);
    if (!ch || ch.adminId !== a.adminId) return signinFailed();
    const v = await deps.passkeys.verifyRegistration({ response: i.response, challenge: ch.challenge, origin: deps.rp.origin, rpId: deps.rp.id });
    if (v.kind !== "ok") return signinFailed();
    const passkeyId = newId();
    const name = i.name?.trim().slice(0, 60) || passkeyName(v.value.attachment);
    if (!(await r.admin.insertPasskey({ id: passkeyId, adminId: a.adminId, ...v.value, name, createdAt: now }))) {
      return rejected("CONFLICT", "That passkey is already registered.");
    }
    await r.compliance.audit(teamAudit(a, { at: now, action: "admin:passkey:add", subjectId: passkeyId, note: null, after: passkeyName(v.value.attachment) }));
    return ok({ passkeyId });
  });
}

/**
 * Revokes one of the caller's passkeys (sudo, with a reason), audited `admin:passkey:revoke`. Refuses
 * `ADMIN_LAST_PASSKEY` for their last live passkey, checked under the admin row's lock so two revokes at once cannot
 * both pass. Sessions it signed in end at their next request (`resolveAdmin`).
 */
export async function revokePasskey(deps: Pick<AdminAuthDeps, "uow" | "clock">, a: AdminCaller, i: { passkeyId: string; reason: string }): Promise<Outcome<void>> {
  const now = deps.clock.now();
  const gate = ownPasskeyGate(a, now);
  if (gate) return gate;
  const reason = checkReason(i.reason);
  if (!("note" in reason)) return reason;
  return deps.uow.run(async (r) => {
    await r.admin.lockAdmin(a.adminId);
    const live = await r.admin.passkeysOf(a.adminId);
    if (!live.some((p) => p.id === i.passkeyId)) return rejected("NOT_FOUND", "No such passkey.");
    if (live.length <= 1) return rejected("ADMIN_LAST_PASSKEY", "Add another passkey before removing your last one.");
    if (!(await r.admin.revokePasskey(i.passkeyId, now))) return rejected("NOT_FOUND", "No such passkey.");
    await r.compliance.audit(teamAudit(a, { at: now, action: "admin:passkey:revoke", subjectId: i.passkeyId, note: reason.note }));
    return ok(undefined);
  });
}
