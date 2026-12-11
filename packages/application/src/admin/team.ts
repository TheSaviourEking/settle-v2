import { ADMIN_ROLE_LABELS, ADMIN_ROLES, can, newId, ok, rejected, type AdminRole, type Outcome } from "@settle/contracts";
import type { Admin, AuditRow, Clock, Notifier, RandomSource, Repos, UnitOfWork } from "@settle/ports";
import { ADMIN_SESSION, newToken, checkReason, sudoLapsed, teamAudit, tokenSha, type AdminCaller } from "./auth.js";

/** Invites are emailed directly through the notifier, never through the outbox (D29). */
export type TeamDeps = { uow: UnitOfWork; clock: Clock; random: RandomSource; notifier: Notifier; adminOrigin: string };
/** The CLI's invite (D29) sends nothing: it prints the link. */
export type CliInviteDeps = Omit<TeamDeps, "notifier">;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NAME_MAX = 100;

const forbidden = <T>(): Outcome<T> => rejected("ADMIN_FORBIDDEN", "You cannot do that.");
const lastOwner = <T>(): Outcome<T> => rejected("ADMIN_LAST_OWNER", "Settle needs at least one active Owner.");
const isRole = (r: string): r is AdminRole => (ADMIN_ROLES as readonly string[]).includes(r);
const isActiveOwner = (a: Admin): boolean => a.role === "owner" && a.status === "active";

/** Raised inside a transaction to roll it back. */
class Rollback extends Error {
  constructor(readonly outcome: Outcome<never>) {
    super("rolled back");
  }
}

async function rollbackOn<T>(fn: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Rollback) return e.outcome;
    throw e;
  }
}

/** The gate of every team call: `team.manage`, sudo and a reason (D15, D17). Before any read. */
function gate(a: AdminCaller, now: Date, raw: string): { note: string } | Outcome<never> {
  if (!can(a.role, "team.manage")) return forbidden();
  if (sudoLapsed(a, now)) return rejected("ADMIN_SUDO_REQUIRED", "Confirm with your passkey first.");
  return checkReason(raw);
}

/** The caller, read again in the transaction: still active, still allowed to manage the team. */
async function stillManages(r: Repos, a: AdminCaller): Promise<boolean> {
  const me = await r.admin.adminById(a.adminId);
  return me !== null && me.status === "active" && can(me.role, "team.manage");
}

type InviteInput = { email: string; name: string; role: AdminRole };

function checkInvite(i: { email: string; name: string; role: string }): InviteInput | Outcome<never> {
  const email = i.email.trim().toLowerCase();
  const name = i.name.trim();
  if (!EMAIL.test(email) || email.length > 254) return rejected("VALIDATION", "Enter an email address.");
  if (name === "" || name.length > NAME_MAX) return rejected("VALIDATION", "Enter their name.");
  if (!isRole(i.role)) return rejected("VALIDATION", "Pick a role.");
  return { email, name, role: i.role };
}

/**
 * Writes one invite in the caller's transaction: a new admin (`invited`), or a new link for an admin who has one
 * already, then the token as sha256 only and the `admin:invite` audit row. Someone already `invited` or `disabled`
 * takes the role given (they are not active, so no Owner rule is at stake) and is `invited` again; their earlier
 * unused links stop working. An active admin is refused (`ADMIN_FORBIDDEN`): disable them first.
 */
async function writeInvite(
  r: Repos,
  now: Date,
  i: InviteInput & { invitedBy: string | null; sha: Uint8Array; audit: (row: Omit<AuditRow, "actor" | "adminId" | "category" | "requestId" | "auth">) => AuditRow; note: string },
): Promise<Outcome<{ adminId: string }>> {
  const existing = await r.admin.adminByEmail(i.email);
  let adminId: string;
  let before: string | undefined;
  if (!existing) {
    adminId = newId();
    if (!(await r.admin.insertAdmin({ id: adminId, email: i.email, name: i.name, role: i.role, status: "invited", invitedBy: i.invitedBy, createdAt: now }))) {
      return rejected("CONFLICT", "Someone was just invited with that email.");
    }
  } else if (existing.status === "active") {
    // A link for an active admin would let whoever holds it add their own passkey to that account: disable them
    // first (which revokes their passkeys), then invite again.
    return rejected("ADMIN_FORBIDDEN", "They are already an active admin. Disable them first to invite them again.");
  } else {
    adminId = existing.id;
    before = existing.status;
    if (existing.role !== i.role) await r.admin.setRole(adminId, i.role);
    if (existing.status !== "invited") await r.admin.setStatus(adminId, "invited");
  }
  // Only the newest link joins.
  await r.admin.retireInvites(adminId, now);
  await r.admin.insertInvite({ tokenSha256: i.sha, adminId, expiresAt: new Date(now.getTime() + ADMIN_SESSION.inviteMs) });
  await r.compliance.audit(
    i.audit({ at: now, action: "admin:invite", subjectId: adminId, note: i.note, ...(before === undefined ? {} : { before }), after: ADMIN_ROLE_LABELS[i.role] }),
  );
  return ok({ adminId });
}

/** The token rides in the fragment: a browser never sends it to a server, so no access log or proxy can keep it. */
const joinLink = (origin: string, token: string): string => `${origin.replace(/\/+$/, "")}/admin/join#t=${token}`;

/**
 * Invites an admin (`team.manage`, sudo, reason). In one transaction: the admin row, the token (32 random bytes,
 * base64url) stored only as sha256, and `admin:invite` (TEAM). After commit the link `{adminOrigin}/admin/join#t=…`
 * is emailed directly through the notifier (`admin_invite`), never the outbox: the worker cannot read admin tables
 * and the token must not sit in `outbox.payload`. When the send is rejected or unknown (or throws), the answer
 * carries the link instead, for the console to show the inviter once. The token is never stored or logged.
 */
export async function invite(
  deps: TeamDeps,
  a: AdminCaller,
  i: { email: string; name: string; role: AdminRole; reason: string },
): Promise<Outcome<{ adminId: string; sent: true } | { adminId: string; sent: false; link: string }>> {
  const now = deps.clock.now();
  const g = gate(a, now, i.reason);
  if (!("note" in g)) return g;
  const input = checkInvite(i);
  if ("kind" in input) return input;
  const token = newToken(deps.random);
  const done = await deps.uow.run(async (r): Promise<Outcome<{ adminId: string }>> => {
    if (!(await stillManages(r, a))) return forbidden();
    return writeInvite(r, now, { ...input, invitedBy: a.adminId, sha: tokenSha(token), audit: (row) => teamAudit(a, row), note: g.note });
  });
  if (done.kind !== "ok") return done;
  const link = joinLink(deps.adminOrigin, token);
  let sent = false;
  try {
    const s = await deps.notifier.send({ channel: "email", to: input.email, template: "admin_invite", data: { inviter: a.name, role: ADMIN_ROLE_LABELS[input.role], link } });
    sent = s.kind === "ok";
  } catch {
    sent = false;
  }
  return ok(sent ? { adminId: done.value.adminId, sent: true } : { adminId: done.value.adminId, sent: false, link });
}

/**
 * The bootstrap invite (D29, `ops:admin:invite`, over the owner connection): the same invite, audited as `actor`
 * with the checked `note`, and the join link returned to print. It sends no email.
 */
export async function inviteFromCli(
  deps: CliInviteDeps,
  i: { email: string; name: string; role: AdminRole; actor: string; note: string },
): Promise<Outcome<{ adminId: string; link: string }>> {
  const now = deps.clock.now();
  const note = checkReason(i.note);
  if (!("note" in note)) return note;
  const input = checkInvite(i);
  if ("kind" in input) return input;
  const token = newToken(deps.random);
  const done = await deps.uow.run((r) =>
    writeInvite(r, now, { ...input, invitedBy: null, sha: tokenSha(token), audit: (row) => ({ ...row, actor: i.actor, category: "TEAM" }), note: note.note }),
  );
  return done.kind === "ok" ? ok({ adminId: done.value.adminId, link: joinLink(deps.adminOrigin, token) }) : done;
}

/**
 * Locks every active Owner row, then reads the caller and the target. The last-Owner rule is checked before the
 * caller's own standing, so a caller demoted a moment ago (two Owners demoting each other) is told `ADMIN_LAST_OWNER`.
 */
async function teamChange(
  r: Repos,
  a: AdminCaller,
  adminId: string,
  removesOwner: (target: Admin) => boolean,
): Promise<{ target: Admin } | Outcome<never>> {
  const owners = await r.admin.activeOwners();
  const target = await r.admin.adminById(adminId);
  if (!target) return rejected("NOT_FOUND", "No such admin.");
  if (isActiveOwner(target) && removesOwner(target) && owners <= 1) return lastOwner();
  if (!(await stillManages(r, a))) return forbidden();
  return { target };
}

/**
 * Changes another admin's role (`team.manage`, sudo, reason), audited `admin:role` (TEAM) with the role labels before
 * and after. Your own role cannot be changed (`ADMIN_FORBIDDEN`); the last active Owner cannot be demoted
 * (`ADMIN_LAST_OWNER`, under a `FOR UPDATE` of every active Owner row). The same role is a no-op, unaudited.
 */
export async function changeRole(
  deps: Pick<TeamDeps, "uow" | "clock">,
  a: AdminCaller,
  i: { adminId: string; role: AdminRole; reason: string },
): Promise<Outcome<{ before: AdminRole; after: AdminRole }>> {
  const now = deps.clock.now();
  const g = gate(a, now, i.reason);
  if (!("note" in g)) return g;
  if (i.adminId === a.adminId) return forbidden();
  if (!isRole(i.role)) return rejected("VALIDATION", "Pick a role.");
  return rollbackOn(() =>
    deps.uow.run(async (r): Promise<Outcome<{ before: AdminRole; after: AdminRole }>> => {
      const c = await teamChange(r, a, i.adminId, () => i.role !== "owner");
      if ("kind" in c) return c;
      const before = c.target.role;
      if (before === i.role) return ok({ before, after: i.role });
      if (!(await r.admin.setRole(c.target.id, i.role))) throw new Rollback(rejected("NOT_FOUND", "No such admin."));
      await r.compliance.audit(
        teamAudit(a, { at: now, action: "admin:role", subjectId: c.target.id, note: g.note, before: ADMIN_ROLE_LABELS[before], after: ADMIN_ROLE_LABELS[i.role] }),
      );
      return ok({ before, after: i.role });
    }),
  );
}

/**
 * Disables another admin (`team.manage`, sudo, reason) and revokes their sessions, audited `admin:disable` (TEAM).
 * Admins are never deleted. You cannot disable yourself (`ADMIN_FORBIDDEN`), nor the last active Owner
 * (`ADMIN_LAST_OWNER`). Disabling a disabled admin is a no-op, unaudited.
 */
export async function disable(deps: Pick<TeamDeps, "uow" | "clock">, a: AdminCaller, i: { adminId: string; reason: string }): Promise<Outcome<{ sessionsEnded: number }>> {
  const now = deps.clock.now();
  const g = gate(a, now, i.reason);
  if (!("note" in g)) return g;
  if (i.adminId === a.adminId) return forbidden();
  return rollbackOn(() =>
    deps.uow.run(async (r): Promise<Outcome<{ sessionsEnded: number }>> => {
      const c = await teamChange(r, a, i.adminId, () => true);
      if ("kind" in c) return c;
      if (c.target.status === "disabled") return ok({ sessionsEnded: 0 });
      if (!(await r.admin.setStatus(c.target.id, "disabled"))) throw new Rollback(rejected("NOT_FOUND", "No such admin."));
      const sessionsEnded = await r.admin.revokeSessionsOf(c.target.id, now);
      // Their passkeys too: a later re-invite joins with a new passkey and cannot revive a lost or stolen one.
      await r.admin.revokePasskeysOf(c.target.id, now);
      await r.compliance.audit(teamAudit(a, { at: now, action: "admin:disable", subjectId: c.target.id, note: g.note, before: c.target.status, after: "disabled" }));
      return ok({ sessionsEnded });
    }),
  );
}
