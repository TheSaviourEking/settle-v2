import type { Chain, ChainAddress } from "@settle/contracts";
import { usd } from "@settle/contracts";
import type { LinkRepo, PaymentLink } from "@settle/ports";
import { and, count, desc, eq, gt, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { paymentLinks, payerIntents, receipts, users, walletAddresses } from "../schema/index.js";

const toLink = (r: typeof paymentLinks.$inferSelect): PaymentLink => ({
  id: r.id,
  userId: r.userId,
  slug: r.slug,
  amount: r.amount === null ? null : usd(r.amount),
  note: r.note,
  expiresAt: r.expiresAt,
  status: r.status,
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
