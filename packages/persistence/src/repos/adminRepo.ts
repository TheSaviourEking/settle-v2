import type { Admin, AdminNote, AdminPasskey, AdminRepo, AdminSession } from "@settle/ports";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { adminInvites, adminNotes, adminPasskeys, admins, adminSessions, contacts, rateEvents, recoveryAttempts, webauthnChallenges } from "../schema/index.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const toAdmin = (r: typeof admins.$inferSelect): Admin => ({ ...r });
const toPasskey = (r: typeof adminPasskeys.$inferSelect): AdminPasskey => ({ ...r, transports: [...r.transports] });
/** Never carries the token hash back out. */
const toSession = (r: typeof adminSessions.$inferSelect): AdminSession => ({
  id: r.id,
  adminId: r.adminId,
  passkeyId: r.passkeyId,
  createdAt: r.createdAt,
  expiresAt: r.expiresAt,
  lastSeenAt: r.lastSeenAt,
  sudoAt: r.sudoAt,
  revokedAt: r.revokedAt,
  userAgent: r.userAgent,
});
const toNote = (r: typeof adminNotes.$inferSelect): AdminNote => ({ ...r });

/**
 * Admins, passkeys, sessions, invites, challenges and notes (0037). Only settle_admin may touch these tables: through
 * the app role every call throws. Nothing here logs: a token hash, challenge or public key never leaves the call.
 */
export function createAdminRepo(tx: Tx): AdminRepo {
  return {
    async adminById(id) {
      if (!UUID.test(id)) return null;
      const [r] = await tx.select().from(admins).where(eq(admins.id, id));
      return r ? toAdmin(r) : null;
    },

    async lockAdmin(id) {
      if (!UUID.test(id)) return null;
      const [r] = await tx.select().from(admins).where(eq(admins.id, id)).for("update");
      return r ? toAdmin(r) : null;
    },

    async adminByEmail(email) {
      const [r] = await tx.select().from(admins).where(eq(admins.email, email.trim().toLowerCase()));
      return r ? toAdmin(r) : null;
    },

    async insertAdmin(a) {
      const rows = await tx
        .insert(admins)
        .values({ ...a, email: a.email.trim().toLowerCase() })
        .onConflictDoNothing({ target: admins.email })
        .returning({ id: admins.id });
      return rows.length === 1;
    },

    async setRole(id, role) {
      if (!UUID.test(id)) return false;
      const rows = await tx.update(admins).set({ role }).where(eq(admins.id, id)).returning({ id: admins.id });
      return rows.length === 1;
    },

    async setStatus(id, status) {
      if (!UUID.test(id)) return false;
      const rows = await tx.update(admins).set({ status }).where(eq(admins.id, id)).returning({ id: admins.id });
      return rows.length === 1;
    },

    async activeOwners() {
      // Every active Owner row held FOR UPDATE: two Owners demoting each other at once serialise here.
      const rows = await tx
        .select({ id: admins.id })
        .from(admins)
        .where(and(eq(admins.role, "owner"), eq(admins.status, "active")))
        .orderBy(asc(admins.id))
        .for("update");
      return rows.length;
    },

    async listAdmins() {
      const rows = await tx.select().from(admins).orderBy(asc(admins.createdAt), asc(admins.id));
      return rows.map(toAdmin);
    },

    async insertPasskey(p) {
      const rows = await tx
        .insert(adminPasskeys)
        .values({ ...p, transports: [...p.transports] })
        .onConflictDoNothing({ target: adminPasskeys.credentialId })
        .returning({ id: adminPasskeys.id });
      return rows.length === 1;
    },

    async passkeyByCredential(credentialId) {
      const [r] = await tx.select().from(adminPasskeys).where(eq(adminPasskeys.credentialId, credentialId));
      return r ? toPasskey(r) : null;
    },

    async passkeysOf(adminId) {
      if (!UUID.test(adminId)) return [];
      const rows = await tx
        .select()
        .from(adminPasskeys)
        .where(and(eq(adminPasskeys.adminId, adminId), isNull(adminPasskeys.revokedAt)))
        .orderBy(asc(adminPasskeys.createdAt), asc(adminPasskeys.id));
      return rows.map(toPasskey);
    },

    async touchPasskey(id, signCount, at) {
      if (!UUID.test(id)) return false;
      // One conditional write: of two uses read against the same stored counter, the lower cannot land after the higher.
      const rows = await tx
        .update(adminPasskeys)
        .set({ signCount, lastUsedAt: at })
        .where(and(eq(adminPasskeys.id, id), signCount === 0 ? eq(adminPasskeys.signCount, 0) : lt(adminPasskeys.signCount, signCount)))
        .returning({ id: adminPasskeys.id });
      return rows.length === 1;
    },

    async revokePasskey(id, at) {
      if (!UUID.test(id)) return false;
      const rows = await tx
        .update(adminPasskeys)
        .set({ revokedAt: at })
        .where(and(eq(adminPasskeys.id, id), isNull(adminPasskeys.revokedAt)))
        .returning({ id: adminPasskeys.id });
      return rows.length === 1;
    },

    async livePasskeyCount(adminId) {
      if (!UUID.test(adminId)) return 0;
      const [r] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(adminPasskeys)
        .where(and(eq(adminPasskeys.adminId, adminId), isNull(adminPasskeys.revokedAt)));
      return r?.n ?? 0;
    },

    async insertSession(s) {
      await tx.insert(adminSessions).values({ ...s, lastSeenAt: s.createdAt });
    },

    async sessionByToken(tokenSha256, now, idleMs) {
      const idleSince = new Date(now.getTime() - idleMs);
      const [r] = await tx
        .update(adminSessions)
        .set({ lastSeenAt: now })
        .where(
          and(
            eq(adminSessions.tokenSha256, tokenSha256),
            isNull(adminSessions.revokedAt),
            gt(adminSessions.expiresAt, now),
            gt(adminSessions.lastSeenAt, idleSince),
          ),
        )
        .returning();
      return r ? toSession(r) : null;
    },

    async setSudo(sessionId, at) {
      if (!UUID.test(sessionId)) return false;
      const rows = await tx
        .update(adminSessions)
        .set({ sudoAt: at })
        .where(and(eq(adminSessions.id, sessionId), isNull(adminSessions.revokedAt)))
        .returning({ id: adminSessions.id });
      return rows.length === 1;
    },

    async revokeSession(id, at) {
      if (!UUID.test(id)) return false;
      const rows = await tx
        .update(adminSessions)
        .set({ revokedAt: at })
        .where(and(eq(adminSessions.id, id), isNull(adminSessions.revokedAt)))
        .returning({ id: adminSessions.id });
      return rows.length === 1;
    },

    async revokeSessionsOf(adminId, at) {
      if (!UUID.test(adminId)) return 0;
      const rows = await tx
        .update(adminSessions)
        .set({ revokedAt: at })
        .where(and(eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt)))
        .returning({ id: adminSessions.id });
      return rows.length;
    },

    async revokePasskeysOf(adminId, at) {
      if (!UUID.test(adminId)) return 0;
      const rows = await tx
        .update(adminPasskeys)
        .set({ revokedAt: at })
        .where(and(eq(adminPasskeys.adminId, adminId), isNull(adminPasskeys.revokedAt)))
        .returning({ id: adminPasskeys.id });
      return rows.length;
    },

    async retireInvites(adminId, at) {
      if (!UUID.test(adminId)) return 0;
      const rows = await tx
        .update(adminInvites)
        .set({ usedAt: at })
        .where(and(eq(adminInvites.adminId, adminId), isNull(adminInvites.usedAt)))
        .returning({ adminId: adminInvites.adminId });
      return rows.length;
    },

    async insertInvite(i) {
      await tx.insert(adminInvites).values(i);
    },

    async inviteByToken(tokenSha256, now) {
      const [r] = await tx
        .select({ adminId: adminInvites.adminId, expiresAt: adminInvites.expiresAt })
        .from(adminInvites)
        .where(and(eq(adminInvites.tokenSha256, tokenSha256), isNull(adminInvites.usedAt), gt(adminInvites.expiresAt, now)));
      return r ?? null;
    },

    async useInvite(tokenSha256, at) {
      const rows = await tx
        .update(adminInvites)
        .set({ usedAt: at })
        .where(and(eq(adminInvites.tokenSha256, tokenSha256), isNull(adminInvites.usedAt), gt(adminInvites.expiresAt, at)))
        .returning({ adminId: adminInvites.adminId });
      return rows.length === 1;
    },

    async insertChallenge(c) {
      await tx.insert(webauthnChallenges).values(c);
    },

    async takeChallenge(id, purpose, now) {
      if (!UUID.test(id)) return null;
      const [r] = await tx
        .update(webauthnChallenges)
        .set({ usedAt: now })
        .where(
          and(
            eq(webauthnChallenges.id, id),
            eq(webauthnChallenges.purpose, purpose),
            isNull(webauthnChallenges.usedAt),
            gt(webauthnChallenges.expiresAt, now),
          ),
        )
        .returning({ challenge: webauthnChallenges.challenge, adminId: webauthnChallenges.adminId });
      return r ?? null;
    },

    async purgeExpired(now, limit) {
      const n = Math.max(0, Math.floor(limit));
      if (n === 0) return { challenges: 0, sessions: 0, invites: 0 };
      // Bounded: each statement deletes at most `n` rows, so a backlog drains over several calls. SKIP LOCKED: concurrent
      // purges (and a sign-in holding a row) never wait on each other.
      const challenges = await tx
        .delete(webauthnChallenges)
        .where(
          inArray(
            webauthnChallenges.id,
            tx.select({ id: webauthnChallenges.id }).from(webauthnChallenges).where(or(isNotNull(webauthnChallenges.usedAt), lte(webauthnChallenges.expiresAt, now))).limit(n).for("update", { skipLocked: true }),
          ),
        )
        .returning({ id: webauthnChallenges.id });
      const sessions = await tx
        .delete(adminSessions)
        .where(
          inArray(
            adminSessions.id,
            tx.select({ id: adminSessions.id }).from(adminSessions).where(or(isNotNull(adminSessions.revokedAt), lte(adminSessions.expiresAt, now))).limit(n).for("update", { skipLocked: true }),
          ),
        )
        .returning({ id: adminSessions.id });
      const invites = await tx
        .delete(adminInvites)
        .where(
          inArray(
            adminInvites.tokenSha256,
            tx.select({ t: adminInvites.tokenSha256 }).from(adminInvites).where(or(isNotNull(adminInvites.usedAt), lte(adminInvites.expiresAt, now))).limit(n).for("update", { skipLocked: true }),
          ),
        )
        .returning({ adminId: adminInvites.adminId });
      return { challenges: challenges.length, sessions: sessions.length, invites: invites.length };
    },

    async unlockCodes(userId) {
      if (!UUID.test(userId)) return 0;
      const held = await tx.select({ kind: contacts.kind, value: contacts.value }).from(contacts).where(eq(contacts.userId, userId));
      const attempts = await tx.select({ id: recoveryAttempts.id }).from(recoveryAttempts).where(eq(recoveryAttempts.userId, userId));
      const buckets = [...held.map((c) => `code:contact:${c.kind}:${c.value}`), `stepup:user:${userId}`, ...attempts.map((a) => `recovery:code:${a.id}`)];
      const gone = await tx.delete(rateEvents).where(inArray(rateEvents.bucket, buckets)).returning({ bucket: rateEvents.bucket });
      return gone.length;
    },

    async insertNote(n) {
      await tx.insert(adminNotes).values(n);
    },

    async notesOf(userId) {
      if (!UUID.test(userId)) return [];
      const rows = await tx
        .select()
        .from(adminNotes)
        .where(eq(adminNotes.userId, userId))
        .orderBy(desc(adminNotes.createdAt), desc(adminNotes.id));
      return rows.map(toNote);
    },
  };
}
