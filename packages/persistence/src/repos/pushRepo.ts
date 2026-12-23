import { newId } from "@settle/contracts";
import type { PushExcept, PushRepo } from "@settle/ports";
import { and, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { pushSubscriptions as subs, sessions } from "../schema/index.js";

/** Browser push subscriptions. Nothing here is ever logged. */
export function createPushRepo(tx: Tx): PushRepo {
  const device = { id: subs.id, endpoint: subs.endpoint, p256dh: subs.p256dh, auth: subs.auth };
  /** Only a subscription whose own session is live: a signed-out, revoked or expired one gets nothing. */
  const notOf = (except: PushExcept | undefined) => {
    if (except === undefined) return undefined;
    const browser = except.deviceSha256;
    return and(ne(subs.sessionId, except.sessionId), browser === null ? undefined : sql`${sessions.deviceSha256} is distinct from ${browser}`);
  };
  const liveOf = (userId: string, now: Date, except: PushExcept | undefined) =>
    tx
      .select(device)
      .from(subs)
      .innerJoin(sessions, and(eq(sessions.id, subs.sessionId), eq(sessions.userId, subs.userId)))
      .where(and(eq(subs.userId, userId), notOf(except), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)));

  return {
    async save({ userId, sessionId, endpoint, p256dh, auth, now }, max) {
      // Rows of ended sessions go first, so they never crowd out a live device.
      const ended = tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.userId, userId), or(isNotNull(sessions.revokedAt), lte(sessions.expiresAt, now))));
      await tx.delete(subs).where(and(eq(subs.userId, userId), inArray(subs.sessionId, ended)));
      // One per sign-in: a new address replaces the session's old one, so one sign-in cannot push the person's other
      // devices past `max`. Saves of one session wait their turn, or two at once would each keep their own.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`push:${sessionId}`}, 0))`);
      await tx.delete(subs).where(and(eq(subs.sessionId, sessionId), ne(subs.endpoint, endpoint)));
      await tx
        .insert(subs)
        .values({ id: newId(), userId, sessionId, endpoint, p256dh, auth, createdAt: now })
        .onConflictDoUpdate({ target: subs.endpoint, set: { userId, sessionId, p256dh, auth, createdAt: now } });
      await tx.execute(sql`
        delete from push_subscriptions where user_id = ${userId}
          and id not in (select id from push_subscriptions where user_id = ${userId} order by created_at desc, id desc limit ${max})`);
    },
    async remove(userId, endpoint) {
      await tx.delete(subs).where(and(eq(subs.userId, userId), eq(subs.endpoint, endpoint)));
    },
    async removeById(id) {
      await tx.delete(subs).where(eq(subs.id, id));
    },
    async removeOfSession(sessionId) {
      await tx.delete(subs).where(eq(subs.sessionId, sessionId));
    },
    async live(userId, now, except) {
      return liveOf(userId, now, except).orderBy(subs.createdAt, subs.id);
    },
    async liveOne(id, userId, now, except) {
      const [row] = await tx
        .select(device)
        .from(subs)
        .innerJoin(sessions, and(eq(sessions.id, subs.sessionId), eq(sessions.userId, subs.userId)))
        .where(and(eq(subs.id, id), eq(subs.userId, userId), notOf(except), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)));
      return row ?? null;
    },
    async endpointsOfSession(sessionId) {
      const rows = await tx.select({ endpoint: subs.endpoint }).from(subs).where(eq(subs.sessionId, sessionId));
      return rows.map((r) => r.endpoint);
    },
  };
}
