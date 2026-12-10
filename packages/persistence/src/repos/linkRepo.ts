import type { Chain, ChainAddress } from "@settle/contracts";
import { usd } from "@settle/contracts";
import type { LinkRepo, PaymentLink } from "@settle/ports";
import { and, count, desc, eq, gt, gte, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { paymentLinks, payerIntents, receipts, users, walletAddresses } from "../schema/index.js";
import { alias } from "drizzle-orm/pg-core";

const toLink = (r: typeof paymentLinks.$inferSelect): PaymentLink => ({
  id: r.id,
  userId: r.userId,
  slug: r.slug,
  amount: r.amount === null ? null : usd(r.amount),
  note: r.note,
  expiresAt: r.expiresAt,
  status: r.status,
  requestedFrom: r.requestedFrom,
});

export function createLinkRepo(tx: Tx): LinkRepo {
  return {
    async findPayee(username) {
      const [row] = await tx
        .select({ userId: users.id, walletStatus: users.walletStatus })
        .from(users)
        .where(eq(users.username, username));
      return row ?? null;
    },

    async walletAddresses(userId) {
      const rows = await tx
        .select({ chain: walletAddresses.chain, address: walletAddresses.address })
        .from(walletAddresses)
        .where(eq(walletAddresses.userId, userId));
      return rows.map((r): ChainAddress => ({ chain: r.chain as Chain, address: r.address }));
    },

    async insertLink(l) {
      const rows = await tx
        .insert(paymentLinks)
        .values({
          id: l.id,
          userId: l.userId,
          slug: l.slug,
          amount: l.amount,
          note: l.note,
          expiresAt: l.expiresAt,
          status: l.status,
          createdAt: l.createdAt,
          requestedFrom: l.requestedFrom,
        })
        .onConflictDoNothing()
        .returning({ id: paymentLinks.id });
      return rows.length > 0;
    },

    async listLinks(userId) {
      const rows = await tx
        .select()
        .from(paymentLinks)
        .where(eq(paymentLinks.userId, userId))
        .orderBy(desc(paymentLinks.createdAt), desc(paymentLinks.id));
      return rows.map(toLink);
    },

    async getLink(userId, linkId) {
      const [row] = await tx
        .select()
        .from(paymentLinks)
        .where(and(eq(paymentLinks.id, linkId), eq(paymentLinks.userId, userId)));
      return row ? toLink(row) : null;
    },

    async getLinkForUpdate(userId, linkId) {
      const [row] = await tx
        .select()
        .from(paymentLinks)
        .where(and(eq(paymentLinks.id, linkId), eq(paymentLinks.userId, userId)))
        .for("update");
      return row ? toLink(row) : null;
    },

    async getLinkBySlug(userId, slug) {
      const [row] = await tx
        .select()
        .from(paymentLinks)
        .where(and(eq(paymentLinks.slug, slug), eq(paymentLinks.userId, userId)));
      return row ? toLink(row) : null;
    },

    async closeLink(userId, linkId) {
      const closed = await tx
        .update(paymentLinks)
        .set({ status: "closed" })
        .where(and(eq(paymentLinks.id, linkId), eq(paymentLinks.userId, userId), eq(paymentLinks.status, "open")))
        .returning({ id: paymentLinks.id });
      if (closed.length > 0) return "closed";
      const [row] = await tx
        .select({ status: paymentLinks.status })
        .from(paymentLinks)
        .where(and(eq(paymentLinks.id, linkId), eq(paymentLinks.userId, userId)));
      if (!row) return "not_found";
      return row.status === "closed" ? "closed" : "not_open";
    },

    async findRequestee(username) {
      const [row] = await tx.select({ userId: users.id, displayName: users.displayName }).from(users).where(eq(users.username, username));
      return row ?? null;
    },

    async lockRequests(userId) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"requests:" + userId}, 0))`);
    },

    async countRequestsTo(requesterId, requesteeId, since) {
      const [row] = await tx
        .select({ n: count() })
        .from(paymentLinks)
        .where(and(eq(paymentLinks.userId, requesterId), eq(paymentLinks.requestedFrom, requesteeId), gte(paymentLinks.createdAt, since)));
      return row?.n ?? 0;
    },

    async countOpenRequests(requesterId, now) {
      const [row] = await tx
        .select({ n: count() })
        .from(paymentLinks)
        .where(
          and(
            eq(paymentLinks.userId, requesterId),
            isNotNull(paymentLinks.requestedFrom),
            eq(paymentLinks.status, "open"),
            or(isNull(paymentLinks.expiresAt), gt(paymentLinks.expiresAt, now)),
          ),
        );
      return row?.n ?? 0;
    },

    async listSentRequests(userId) {
      const requestee = alias(users, "requestee");
      const rows = await tx
        .select({
          link: paymentLinks,
          username: requestee.username,
          displayName: requestee.displayName,
          // When the money was credited: a payer's receipt on the link, or the receipt of a send made for it.
          paidAt: sql<Date | null>`(
            select min(c) from (
              select rc.created_at as c from receipts rc where rc.link_id = "payment_links"."id"
              union all
              select rc.created_at from receipts rc join transfers tr on tr.id = rc.transfer_id where tr.link_id = "payment_links"."id"
            ) paid
          )`,
        })
        .from(paymentLinks)
        .leftJoin(requestee, eq(requestee.id, paymentLinks.requestedFrom))
        .where(and(eq(paymentLinks.userId, userId), isNotNull(paymentLinks.amount)))
        .orderBy(desc(paymentLinks.createdAt), desc(paymentLinks.id));
      return rows.map((r) => ({
        ...toLink(r.link),
        createdAt: r.link.createdAt,
        requestee: r.username === null || r.displayName === null ? null : { username: r.username, displayName: r.displayName },
        paidAt: r.paidAt === null ? null : new Date(r.paidAt),
      }));
    },

    async listForYou(userId, now) {
      const rows = await tx
        .select({
          id: paymentLinks.id,
          amount: paymentLinks.amount,
          note: paymentLinks.note,
          expiresAt: paymentLinks.expiresAt,
          username: users.username,
          displayName: users.displayName,
        })
        .from(paymentLinks)
        .innerJoin(users, eq(users.id, paymentLinks.userId))
        .where(
          and(
            eq(paymentLinks.requestedFrom, userId),
            eq(paymentLinks.status, "open"),
            isNull(paymentLinks.dismissedAt),
            or(isNull(paymentLinks.expiresAt), gt(paymentLinks.expiresAt, now)),
          ),
        )
        .orderBy(desc(paymentLinks.createdAt), desc(paymentLinks.id));
      return rows.flatMap((r) =>
        r.amount === null ? [] : [{ id: r.id, from: { username: r.username, displayName: r.displayName }, amount: usd(r.amount), note: r.note, expiresAt: r.expiresAt }],
      );
    },

    async dismissRequest(userId, linkId, now) {
      const [row] = await tx
        .select({ id: paymentLinks.id, dismissedAt: paymentLinks.dismissedAt })
        .from(paymentLinks)
        .where(and(eq(paymentLinks.id, linkId), eq(paymentLinks.requestedFrom, userId)));
      if (!row) return false;
      if (row.dismissedAt === null) await tx.update(paymentLinks).set({ dismissedAt: now }).where(eq(paymentLinks.id, linkId));
      return true;
    },

    async requestNotice(linkId) {
      const [row] = await tx
        .select({
          requestedFrom: paymentLinks.requestedFrom,
          requesterName: users.displayName,
          amount: paymentLinks.amount,
          note: paymentLinks.note,
          status: paymentLinks.status,
          expiresAt: paymentLinks.expiresAt,
          dismissedAt: paymentLinks.dismissedAt,
        })
        .from(paymentLinks)
        .innerJoin(users, eq(users.id, paymentLinks.userId))
        .where(eq(paymentLinks.id, linkId));
      if (!row || row.requestedFrom === null || row.amount === null) return null;
      return { ...row, requestedFrom: row.requestedFrom, amount: usd(row.amount) };
    },

    async lockIntents(userId) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"intents:" + userId}, 0))`);
    },

    async countLiveIntents(userId, now) {
      const [row] = await tx
        .select({ n: count() })
        .from(payerIntents)
        .where(and(eq(payerIntents.userId, userId), eq(payerIntents.status, "open"), gt(payerIntents.expiresAt, now)));
      return row?.n ?? 0;
    },

    async insertIntent(i) {
      await tx.insert(payerIntents).values({
        id: i.id,
        userId: i.userId,
        linkId: i.linkId,
        payerName: i.payerName,
        note: i.note,
        amount: i.amount,
        createdAt: i.createdAt,
        expiresAt: i.expiresAt,
      });
    },

    async findPublicLink(username, slug) {
      const [row] = await tx
        .select({ amount: paymentLinks.amount, note: paymentLinks.note, status: paymentLinks.status, expiresAt: paymentLinks.expiresAt })
        .from(paymentLinks)
        .innerJoin(users, eq(users.id, paymentLinks.userId))
        .where(and(eq(users.username, username), eq(paymentLinks.slug, slug)));
      return row ? { ...row, amount: row.amount === null ? null : usd(row.amount) } : null;
    },

    async intentStatus(intentId) {
      const [row] = await tx
        .select({ id: payerIntents.id, serial: receipts.serial })
        .from(payerIntents)
        .leftJoin(receipts, eq(receipts.intentId, payerIntents.id))
        .where(eq(payerIntents.id, intentId));
      if (!row) return null;
      return row.serial === null ? { status: "waiting" } : { status: "received", receiptSerial: row.serial };
    },
  };
}
