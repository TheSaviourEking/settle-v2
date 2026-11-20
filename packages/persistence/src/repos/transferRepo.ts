import { newId, usd } from "@settle/contracts";
import type { TransferActivityItem, TransferPatch, TransferRecord, TransferRepo } from "@settle/ports";
import { and, asc, desc, eq, gte, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { Tx } from "../db.js";
import { transferEvents, transferQuotes, transfers, users } from "../schema/index.js";

type Row = typeof transfers.$inferSelect;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const optUsd = (v: bigint | null) => (v === null ? null : usd(v));

const toRecord = (r: Row): TransferRecord => ({
  id: r.id,
  userId: r.userId,
  serial: r.serial,
  quoteId: r.quoteId,
  kind: r.kind,
  recipientUserId: r.recipientUserId,
  withdrawAddressId: r.withdrawAddressId,
  toAddress: r.toAddress,
  amountUsd: usd(r.amountUsd),
  bufferUsd: usd(r.bufferUsd),
  linkId: r.linkId,
  note: r.note,
  createdAt: r.createdAt,
  state: r.state,
  stateVersion: r.stateVersion,
  fromBlock: r.fromBlock,
  txHash: r.txHash,
  providerRef: r.providerRef,
  reportedFeeUsd: optUsd(r.reportedFeeUsd),
  actualFeeUsd: optUsd(r.actualFeeUsd),
  failureReason: r.failureReason,
  reviewFlaggedAt: r.reviewFlaggedAt,
  sendingAt: r.sendingAt,
  sentAt: r.sentAt,
  completedAt: r.completedAt,
  scanCursorBlock: r.scanCursorBlock,
  unseenAt: r.unseenAt,
  updatedAt: r.updatedAt,
});

/** Only the keys the patch actually names, so an absent key never overwrites a column. */
function patchColumns(p: TransferPatch): Partial<Row> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (v !== undefined) out[k] = v;
  return out as Partial<Row>;
}

export function createTransferRepo(tx: Tx): TransferRepo {
  const one = async (where: SQL | undefined): Promise<TransferRecord | null> => {
    const [row] = await tx.select().from(transfers).where(where).limit(1);
    return row ? toRecord(row) : null;
  };

  return {
    async insertQuote(q) {
      await tx.insert(transferQuotes).values({ ...q });
    },

    async getQuote(userId, quoteId) {
      const [q] = await tx
        .select()
        .from(transferQuotes)
        .where(and(eq(transferQuotes.id, quoteId), eq(transferQuotes.userId, userId)));
      if (!q) return null;
      return {
        id: q.id,
        userId: q.userId,
        kind: q.kind,
        recipientUserId: q.recipientUserId,
        withdrawAddressId: q.withdrawAddressId,
        toAddress: q.toAddress,
        amountUsd: usd(q.amountUsd),
        bufferUsd: usd(q.bufferUsd),
        estimateUsd: usd(q.estimateUsd),
        linkId: q.linkId,
        note: q.note,
        riskVersion: q.riskVersion,
        limitsVersion: q.limitsVersion,
        flagsVersion: q.flagsVersion,
        expiresAt: q.expiresAt,
        createdAt: q.createdAt,
        usedAt: q.usedAt,
      };
    },

    async markQuoteUsed(quoteId, now) {
      const rows = await tx
        .update(transferQuotes)
        .set({ usedAt: now })
        .where(and(eq(transferQuotes.id, quoteId), isNull(transferQuotes.usedAt)))
        .returning({ id: transferQuotes.id });
      return rows.length === 1;
    },

    async insert(t) {
      // Only a serial collision is absorbed; a second transfer for the same quote still throws.
      const rows = await tx
        .insert(transfers)
        .values({ ...t, state: "reserved", stateVersion: 0, updatedAt: t.createdAt })
        .onConflictDoNothing({ target: transfers.serial })
        .returning({ id: transfers.id });
      if (rows.length === 0) return false;
      await tx.insert(transferEvents).values({ id: newId(), transferId: t.id, at: t.createdAt, fromState: null, toState: "reserved", event: { t: "reserved" } });
      return true;
    },

    get: (id) => one(eq(transfers.id, id)),

    findByQuote: (userId, quoteId) => one(and(eq(transfers.quoteId, quoteId), eq(transfers.userId, userId))),

    getForUser: (userId, idOrSerial) =>
      // A non-uuid never reaches the uuid column (that would be a cast error, not "not found").
      one(and(eq(transfers.userId, userId), UUID.test(idOrSerial) ? or(eq(transfers.id, idOrSerial), eq(transfers.serial, idOrSerial)) : eq(transfers.serial, idOrSerial))),

    async advance(id, fromVersion, patch, event) {
      // The row lock holds the old state steady between this read and the update. Under READ
      // COMMITTED a racer waits here, then re-checks the version and finds no row.
      const [cur] = await tx
        .select({ state: transfers.state })
        .from(transfers)
        .where(and(eq(transfers.id, id), eq(transfers.stateVersion, fromVersion)))
        .for("update");
      if (!cur) return false;
      await tx
        .update(transfers)
        .set({ ...patchColumns(patch), stateVersion: fromVersion + 1, updatedAt: event.at })
        .where(eq(transfers.id, id));
      await tx.insert(transferEvents).values({
        id: newId(),
        transferId: id,
        at: event.at,
        fromState: cur.state,
        toState: patch.state ?? cur.state,
        event: event.data,
      });
      return true;
    },

    async listActive(states, limit, after) {
      if (states.length === 0) return [];
      const rows = await tx
        .select()
        .from(transfers)
        .where(
          and(
            inArray(transfers.state, [...states]),
            after ? sql`(${transfers.updatedAt}, ${transfers.id}) > (${after.updatedAt.toISOString()}::timestamptz, ${after.id}::uuid)` : undefined,
          ),
        )
        .orderBy(asc(transfers.updatedAt), asc(transfers.id))
        .limit(limit);
      return rows.map(toRecord);
    },

    async usedToday(userId, since) {
      const [row] = await tx
        .select({ total: sql<string>`coalesce(sum(${transfers.amountUsd}), 0)::text` })
        .from(transfers)
        .where(and(eq(transfers.userId, userId), gte(transfers.createdAt, since), ne(transfers.state, "failed")));
      return usd(BigInt(row?.total ?? "0"));
    },

    async sentWithHash(chain, txHash) {
      if (chain !== "base") return null;
      return one(and(eq(transfers.txHash, txHash), inArray(transfers.state, ["sent", "completed"])));
    },

    async holderOfHash(txHash) {
      const [row] = await tx.select({ id: transfers.id }).from(transfers).where(eq(transfers.txHash, txHash)).limit(1);
      return row?.id ?? null;
    },

    async setScanCursor(id, block) {
      await tx
        .update(transfers)
        .set({ scanCursorBlock: block })
        .where(and(eq(transfers.id, id), sql`(${transfers.scanCursorBlock} is null or ${transfers.scanCursorBlock} < ${block.toString()}::numeric)`));
    },

    async sendCouldExplain(recipientUserId, amount) {
      const [row] = await tx
        .select({ id: transfers.id })
        .from(transfers)
        .where(
          and(
            eq(transfers.kind, "send"),
            eq(transfers.recipientUserId, recipientUserId),
            eq(transfers.amountUsd, amount),
            inArray(transfers.state, ["sending", "send_unknown", "send_unseen", "sent"]),
          ),
        )
        .limit(1);
      return row !== undefined;
    },

    async recentRecipients(userId, limit) {
      const last = sql<Date>`max(${transfers.createdAt})`;
      const rows = await tx
        .select({ userId: transfers.recipientUserId, lastSentAt: last })
        .from(transfers)
        .where(and(eq(transfers.userId, userId), eq(transfers.kind, "send"), ne(transfers.state, "failed")))
        .groupBy(transfers.recipientUserId)
        .orderBy(sql`max(${transfers.createdAt}) desc`, asc(transfers.recipientUserId))
        .limit(limit);
      return rows.map((r) => ({ userId: r.userId ?? "", lastSentAt: new Date(r.lastSentAt) }));
    },

    async linkInFlight(linkId) {
      const [row] = await tx
        .select({ id: transfers.id })
        .from(transfers)
        .where(and(eq(transfers.linkId, linkId), ne(transfers.state, "failed")))
        .limit(1);
      return row !== undefined;
    },

    async listForActivity(userId, { after, limit }) {
      const rows = await tx
        .select({
          serial: transfers.serial,
          kind: transfers.kind,
          state: transfers.state,
          amountUsd: transfers.amountUsd,
          bufferUsd: transfers.bufferUsd,
          actualFeeUsd: transfers.actualFeeUsd,
          toAddress: transfers.toAddress,
          recipientDisplayName: users.displayName,
          createdAt: transfers.createdAt,
        })
        .from(transfers)
        .leftJoin(users, eq(users.id, transfers.recipientUserId))
        .where(
          and(
            eq(transfers.userId, userId),
            // Same row-value cursor as receipts and payouts: ties on created_at are broken by the unique serial.
            after ? sql`(${transfers.createdAt}, ${transfers.serial}) > (${after.at.toISOString()}::timestamptz, ${after.serial}::text)` : undefined,
          ),
        )
        .orderBy(...(after ? [asc(transfers.createdAt), asc(transfers.serial)] : [desc(transfers.createdAt), desc(transfers.serial)]))
        .limit(limit);
      return rows.map(
        (r): TransferActivityItem => ({
          serial: r.serial,
          kind: r.kind,
          state: r.state,
          amountUsd: usd(r.amountUsd),
          bufferUsd: usd(r.bufferUsd),
          actualFeeUsd: optUsd(r.actualFeeUsd),
          toAddress: r.toAddress,
          recipientDisplayName: r.recipientDisplayName,
          createdAt: r.createdAt,
        }),
      );
    },
  };
}
