import { newId } from "@settle/contracts";
import type { IdentityRepo } from "@settle/ports";
import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { contacts, rateEvents, sessions, signInCodes, signupTickets } from "../schema/index.js";

/** A code stops accepting guesses after this many attempts. */
const MAX_ATTEMPTS = 5;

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
      const [latest] = await tx
        .select({ id: signInCodes.id, expiresAt: signInCodes.expiresAt })
        .from(signInCodes)
        .where(
          and(
            eq(signInCodes.contactKind, contact.kind),
            eq(signInCodes.contactValue, contact.value),
            isNull(signInCodes.usedAt),
          ),
        )
        .orderBy(desc(signInCodes.createdAt), desc(signInCodes.id))
        .limit(1);
      if (!latest) return { status: "none" };
      if (latest.expiresAt.getTime() <= now.getTime()) return { status: "expired" };
      const [row] = await tx
        .update(signInCodes)
        .set({ attempts: sql`${signInCodes.attempts} + 1` })
        .where(and(eq(signInCodes.id, latest.id), isNull(signInCodes.usedAt), lt(signInCodes.attempts, MAX_ATTEMPTS)))
        .returning({ id: signInCodes.id, codeHmac: signInCodes.codeHmac });
      return row ? { status: "attempt", codeId: row.id, codeHmac: row.codeHmac } : { status: "dead" };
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
      const [row] = await tx
        .select({ userId: contacts.userId })
        .from(contacts)
        .where(and(eq(contacts.kind, contact.kind), eq(contacts.value, contact.value)));
      return row?.userId ?? null;
    },

    async createSession({ userId, tokenSha256, userAgent, now, expiresAt }) {
      const sessionId = newId();
      await tx.insert(sessions).values({ id: sessionId, userId, tokenSha256, userAgent, createdAt: now, expiresAt });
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
      await tx
        .update(sessions)
        .set({ revokedAt: now })
        .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)));
    },

    async createSignupTicket({ tokenSha256, contact, expiresAt }) {
      await tx
        .insert(signupTickets)
        .values({ tokenSha256, contactKind: contact.kind, contactValue: contact.value, expiresAt });
    },
  };
}
