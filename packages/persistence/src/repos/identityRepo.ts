import { newId } from "@settle/contracts";
import type { CodeAttempt, IdentityRepo } from "@settle/ports";
import { and, desc, eq, gt, isNull, lt, ne, sql, type SQL, isNotNull } from "drizzle-orm";
import type { Tx } from "../db.js";
import { contacts, rateEvents, sessions, signInCodes, signupTickets, stepUpCodes, userDevices, users } from "../schema/index.js";
import { UUID } from "./uuid.js";

/** A code stops accepting guesses after this many attempts. */
const MAX_ATTEMPTS = 5;

type CodeTable = typeof signInCodes | typeof stepUpCodes;

/**
 * Counts one attempt against the newest unused code matching `unused` (shared by sign-in and step-up
 * codes, so both stop guesses after MAX_ATTEMPTS the same way).
 */
async function spendAttempt(tx: Tx, table: CodeTable, unused: SQL | undefined, now: Date): Promise<CodeAttempt> {
  const [latest] = await tx
    .select({ id: table.id, expiresAt: table.expiresAt })
    .from(table)
    .where(unused)
    .orderBy(desc(table.createdAt), desc(table.id))
    .limit(1);
  if (!latest) return { status: "none" };
  if (latest.expiresAt.getTime() <= now.getTime()) return { status: "expired" };
  const [row] = await tx
    .update(table)
    .set({ attempts: sql`${table.attempts} + 1` })
    .where(and(eq(table.id, latest.id), isNull(table.usedAt), lt(table.attempts, MAX_ATTEMPTS)))
    .returning({ id: table.id, codeHmac: table.codeHmac });
  return row ? { status: "attempt", codeId: row.id, codeHmac: row.codeHmac } : { status: "dead" };
}

const session = {
  sessionId: sessions.id,
  userId: sessions.userId,
  userAgent: sessions.userAgent,
  deviceSha256: sessions.deviceSha256,
  notMeSha256: sessions.notMeSha256,
  createdAt: sessions.createdAt,
  expiresAt: sessions.expiresAt,
  revokedAt: sessions.revokedAt,
};

/** All times come from the caller (the application clock), never from database `now()`. */
export function createIdentityRepo(tx: Tx): IdentityRepo {
  return {
    async consumeRate(buckets, now) {
      // Lock in a stable order so concurrent requests over the same buckets cannot deadlock.
      const sorted = [...buckets].sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0));
      for (const b of sorted) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"rate:" + b.bucket}, 0))`);
      }
      for (const b of sorted) {
        const since = new Date(now.getTime() - b.windowMs);
        const [row] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(rateEvents)
          .where(and(eq(rateEvents.bucket, b.bucket), gt(rateEvents.at, since), isNull(rateEvents.refundedAt)));
        if ((row?.n ?? 0) >= b.limit) return false;
      }
      await tx.insert(rateEvents).values(sorted.map((b) => ({ bucket: b.bucket, at: now })));
      return true;
    },

    async refundRate(bucket, at) {
      await tx.execute(
        sql`update rate_events set refunded_at = ${at.toISOString()}::timestamptz where ctid = (select ctid from rate_events where bucket = ${bucket} and at = ${at.toISOString()}::timestamptz and refunded_at is null limit 1)`,
      );
    },

    async consumeCode(codeId, now) {
      const rows = await tx
        .update(signInCodes)
        .set({ usedAt: now })
        .where(and(eq(signInCodes.id, codeId), isNull(signInCodes.usedAt)))
        .returning({ id: signInCodes.id });
      return rows.length > 0;
    },

    async insertCode({ contact, codeHmac, expiresAt, now }) {
      const id = newId();
      await tx.insert(signInCodes).values({
        id,
        contactKind: contact.kind,
        contactValue: contact.value,
        codeHmac,
        expiresAt,
        createdAt: now,
      });
      return id;
    },

    async takeAttempt(contact, now) {
      return spendAttempt(
        tx,
        signInCodes,
        and(
          eq(signInCodes.contactKind, contact.kind),
          eq(signInCodes.contactValue, contact.value),
          isNull(signInCodes.usedAt),
        ),
        now,
      );
    },

    async insertStepUp({ userId, purpose, subjectId, codeHmac, expiresAt, now }) {
      const id = newId();
      await tx.insert(stepUpCodes).values({ id, userId, purpose, subjectId, codeHmac, expiresAt, createdAt: now });
      return id;
    },

    async takeStepUpAttempt(k, now) {
      return spendAttempt(
        tx,
        stepUpCodes,
        and(
          eq(stepUpCodes.userId, k.userId),
          eq(stepUpCodes.purpose, k.purpose),
          eq(stepUpCodes.subjectId, k.subjectId),
          isNull(stepUpCodes.usedAt),
        ),
        now,
      );
    },

    async returnStepUpAttempt(codeId) {
      await tx
        .update(stepUpCodes)
        .set({ attempts: sql`${stepUpCodes.attempts} - 1` })
        .where(and(eq(stepUpCodes.id, codeId), gt(stepUpCodes.attempts, 0)));
    },

    async consumeStepUpCode(codeId, now) {
      const rows = await tx
        .update(stepUpCodes)
        .set({ usedAt: now })
        .where(and(eq(stepUpCodes.id, codeId), isNull(stepUpCodes.usedAt), gt(stepUpCodes.expiresAt, now)))
        .returning({ id: stepUpCodes.id });
      return rows.length > 0;
    },

    async consumeCodes(contact, codeId, now) {
      const rows = await tx
        .update(signInCodes)
        .set({ usedAt: now })
        .where(
          and(
            eq(signInCodes.contactKind, contact.kind),
            eq(signInCodes.contactValue, contact.value),
            isNull(signInCodes.usedAt),
          ),
        )
        .returning({ id: signInCodes.id });
      return rows.some((r) => r.id === codeId);
    },

    async findUserIdByContact(contact) {
      const owner = async () => {
        const [row] = await tx
          .select({ userId: contacts.userId })
          .from(contacts)
          .where(and(eq(contacts.kind, contact.kind), eq(contacts.value, contact.value)));
        return row?.userId ?? null;
      };
      const userId = await owner();
      if (!userId) return null;
      // Hold the user's row (FOR SHARE) until this transaction ends: a contact change or "It wasn't me" (FOR NO KEY UPDATE)
      // then waits for this sign-in to commit, so its session revoke sees the session. Locking `contacts` itself
      // would need an UPDATE grant there. Then read again: a change that committed while we waited is seen.
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("share");
      return (await owner()) === userId ? userId : null;
    },

    async createSession({ sessionId = newId(), userId, tokenSha256, userAgent, deviceSha256, notMeSha256, now, expiresAt }) {
      await tx.insert(sessions).values({ id: sessionId, userId, tokenSha256, userAgent, deviceSha256, notMeSha256, createdAt: now, expiresAt });
      return { sessionId };
    },

    async findSession(tokenSha256, now) {
      const [row] = await tx
        .select({ userId: sessions.userId, sessionId: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.tokenSha256, tokenSha256), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)));
      return row ?? null;
    },

    async revokeSession(sessionId, now) {
      const rows = await tx
        .update(sessions)
        .set({ revokedAt: now })
        .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)))
        .returning({ id: sessions.id });
      return rows.length > 0;
    },

    async recordDevice(userId, deviceSha256, now) {
      // The primary key makes a second insert of the same browser wait for the first and then do nothing.
      const added = await tx.insert(userDevices).values({ userId, deviceSha256, firstSeenAt: now }).onConflictDoNothing().returning({ userId: userDevices.userId });
      if (added.length === 0) {
        // Forgotten: new again, once. A concurrent sign-in waits here and then finds the mark gone.
        const back = await tx
          .update(userDevices)
          .set({ forgottenAt: null })
          .where(and(eq(userDevices.userId, userId), eq(userDevices.deviceSha256, deviceSha256), isNotNull(userDevices.forgottenAt)))
          .returning({ userId: userDevices.userId });
        return back.length > 0 ? "new" : "known";
      }
      const [other] = await tx
        .select({ userId: userDevices.userId })
        .from(userDevices)
        .where(and(eq(userDevices.userId, userId), ne(userDevices.deviceSha256, deviceSha256)))
        .limit(1);
      return other ? "new" : "first";
    },

    async forgetDevice(userId, deviceSha256, now) {
      await tx.update(userDevices).set({ forgottenAt: now }).where(and(eq(userDevices.userId, userId), eq(userDevices.deviceSha256, deviceSha256)));
    },

    async forgetDevices(userId, now) {
      await tx.update(userDevices).set({ forgottenAt: now }).where(eq(userDevices.userId, userId));
    },

    async deviceForgotten(userId, deviceSha256) {
      const [row] = await tx
        .select({ userId: userDevices.userId })
        .from(userDevices)
        .where(and(eq(userDevices.userId, userId), eq(userDevices.deviceSha256, deviceSha256), isNotNull(userDevices.forgottenAt)));
      return row !== undefined;
    },

    async revokeDeviceSessions(userId, deviceSha256, now) {
      const rows = await tx
        .update(sessions)
        .set({ revokedAt: now })
        .where(and(eq(sessions.userId, userId), eq(sessions.deviceSha256, deviceSha256), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)))
        .returning({ id: sessions.id });
      return rows.map((r) => r.id);
    },

    async sessionById(sessionId) {
      if (!UUID.test(sessionId)) return null;
      const [row] = await tx.select(session).from(sessions).where(eq(sessions.id, sessionId));
      return row ?? null;
    },

    async sessionByNotMe(notMeSha256) {
      const [row] = await tx.select(session).from(sessions).where(eq(sessions.notMeSha256, notMeSha256));
      return row ?? null;
    },

    async createSignupTicket({ tokenSha256, contact, expiresAt }) {
      await tx
        .insert(signupTickets)
        .values({ tokenSha256, contactKind: contact.kind, contactValue: contact.value, expiresAt });
    },
  };
}
