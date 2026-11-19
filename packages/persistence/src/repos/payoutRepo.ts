import { newId, ngn, usd } from "@settle/contracts";
import type { PayoutActivityItem, PayoutPatch, PayoutRecord, PayoutRepo } from "@settle/ports";
import { and, asc, desc, eq, gte, inArray, isNull, notInArray, sql, type SQL } from "drizzle-orm";
import type { Tx } from "../db.js";
import { payoutEvents, payoutQuotes, payouts } from "../schema/index.js";

type Row = typeof payouts.$inferSelect;

const toRecord = (r: Row): PayoutRecord => ({
  id: r.id,
  userId: r.userId,
  serial: r.serial,
  quoteId: r.quoteId,
  bankAccountId: r.bankAccountId,
  bankLabel: r.bankLabel,
  amountUsd: usd(r.amountUsd),
  feeUsd: usd(r.feeUsd),
  feeBps: r.feeBps,
  ngnNetKobo: ngn(r.ngnNetKobo),
  effectiveRate: r.effectiveRate,
  fundingMode: r.fundingMode,
  feeVersion: r.feeVersion,
  riskVersion: r.riskVersion,
  limitsVersion: r.limitsVersion,
  createdAt: r.createdAt,
  state: r.state,
  stateVersion: r.stateVersion,
  providerStatus: r.providerStatus,
  ngnOutKobo: r.ngnOutKobo === null ? null : ngn(r.ngnOutKobo),
  depositAddress: r.depositAddress,
  depositAmountUsd: r.depositAmountUsd === null ? null : usd(r.depositAmountUsd),
  depositExpiresAt: r.depositExpiresAt,
  fundingFromBlock: r.fundingFromBlock,
  transferRef: r.transferRef,
  transferTxHash: r.transferTxHash,
  failureReason: r.failureReason,
  initiatedAt: r.initiatedAt,
  fundedAt: r.fundedAt,
  completedAt: r.completedAt,
  slowNotifiedAt: r.slowNotifiedAt,
  updatedAt: r.updatedAt,
});

/** Only the keys the patch actually names, so an absent key never overwrites a column. */
function patchColumns(p: PayoutPatch): Partial<Row> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (v !== undefined) out[k] = v;
  return out as Partial<Row>;
}

export function createPayoutRepo(tx: Tx): PayoutRepo {
  const one = async (where: SQL | undefined): Promise<PayoutRecord | null> => {
    const [row] = await tx.select().from(payouts).where(where).limit(1);
    return row ? toRecord(row) : null;
  };

  return {
    async usedToday(userId, since) {
      const [row] = await tx
        .select({ total: sql<string>`coalesce(sum(${payouts.amountUsd}), 0)::text` })
        .from(payouts)
        .where(and(eq(payouts.userId, userId), gte(payouts.createdAt, since), notInArray(payouts.state, ["failed", "returned"])));
      return usd(BigInt(row?.total ?? "0"));
    },

    async insertQuote(q) {
      await tx.insert(payoutQuotes).values({
        id: q.id,
        userId: q.userId,
        bankAccountId: q.bankAccountId,
        amountUsd: q.amountUsd,
        feeBps: q.feeBps,
        feeUsd: q.feeUsd,
        providerRate: q.providerRate,
        effectiveRate: q.effectiveRate,
        ngnGrossKobo: q.ngnGrossKobo,
        feeNgnKobo: q.feeNgnKobo,
        ngnNetKobo: q.ngnNetKobo,
        expiresAt: q.expiresAt,
        providerExpiresAt: q.providerExpiresAt,
        feeVersion: q.feeVersion,
        riskVersion: q.riskVersion,
        limitsVersion: q.limitsVersion,
        createdAt: q.createdAt,
      });
    },

    async getQuote(userId, quoteId) {
      const [q] = await tx
        .select()
        .from(payoutQuotes)
        .where(and(eq(payoutQuotes.id, quoteId), eq(payoutQuotes.userId, userId)));
      if (!q) return null;
      return {
        id: q.id,
        userId: q.userId,
        bankAccountId: q.bankAccountId,
        amountUsd: usd(q.amountUsd),
        feeBps: q.feeBps,
        feeUsd: usd(q.feeUsd),
        providerRate: q.providerRate,
        effectiveRate: q.effectiveRate,
        ngnGrossKobo: ngn(q.ngnGrossKobo),
        feeNgnKobo: ngn(q.feeNgnKobo),
        ngnNetKobo: ngn(q.ngnNetKobo),
        expiresAt: q.expiresAt,
        providerExpiresAt: q.providerExpiresAt,
        feeVersion: q.feeVersion,
        riskVersion: q.riskVersion,
        limitsVersion: q.limitsVersion,
        createdAt: q.createdAt,
        usedAt: q.usedAt,
      };
    },

    async markQuoteUsed(quoteId, now) {
      const rows = await tx
        .update(payoutQuotes)
        .set({ usedAt: now })
        .where(and(eq(payoutQuotes.id, quoteId), isNull(payoutQuotes.usedAt)))
        .returning({ id: payoutQuotes.id });
      return rows.length === 1;
    },

    async insert(p) {
      // Only a serial collision is absorbed; a second payout for the same quote still throws.
      const rows = await tx
        .insert(payouts)
        .values({
          id: p.id,
          userId: p.userId,
          serial: p.serial,
          quoteId: p.quoteId,
          bankAccountId: p.bankAccountId,
          bankLabel: p.bankLabel,
          amountUsd: p.amountUsd,
          feeUsd: p.feeUsd,
          feeBps: p.feeBps,
          ngnNetKobo: p.ngnNetKobo,
          effectiveRate: p.effectiveRate,
          fundingMode: p.fundingMode,
          state: "reserved",
          stateVersion: 0,
          feeVersion: p.feeVersion,
          riskVersion: p.riskVersion,
          limitsVersion: p.limitsVersion,
          createdAt: p.createdAt,
          updatedAt: p.createdAt,
        })
        .onConflictDoNothing({ target: payouts.serial })
        .returning({ id: payouts.id });
      if (rows.length === 0) return false;
      await tx.insert(payoutEvents).values({ id: newId(), payoutId: p.id, at: p.createdAt, fromState: null, toState: "reserved", event: { t: "reserved" } });
      return true;
    },

    get: (id) => one(eq(payouts.id, id)),
    getForUser: (userId, id) => one(and(eq(payouts.id, id), eq(payouts.userId, userId))),
    getBySerial: (userId, serial) => one(and(eq(payouts.serial, serial), eq(payouts.userId, userId))),
    findByQuote: (userId, quoteId) => one(and(eq(payouts.quoteId, quoteId), eq(payouts.userId, userId))),

    async advance(id, fromVersion, patch, event) {
      // The row lock holds the old state steady between this read and the update. Under READ
      // COMMITTED a racer waits here, then re-checks the version and finds no row.
      const [cur] = await tx
        .select({ state: payouts.state })
        .from(payouts)
        .where(and(eq(payouts.id, id), eq(payouts.stateVersion, fromVersion)))
        .for("update");
      if (!cur) return false;
      await tx
        .update(payouts)
        .set({ ...patchColumns(patch), stateVersion: fromVersion + 1, updatedAt: event.at })
        .where(eq(payouts.id, id));
      await tx.insert(payoutEvents).values({
        id: newId(),
        payoutId: id,
        at: event.at,
        fromState: cur.state,
        toState: patch.state ?? cur.state,
        event: event.data,
      });
      return true;
    },

    async listActive(states, limit) {
      if (states.length === 0) return [];
      const rows = await tx
        .select()
        .from(payouts)
        .where(inArray(payouts.state, [...states]))
        .orderBy(asc(payouts.updatedAt), asc(payouts.id))
        .limit(limit);
      return rows.map(toRecord);
    },

    async oldestReturning(userId) {
      const [row] = await tx
        .select()
        .from(payouts)
        .where(and(eq(payouts.userId, userId), eq(payouts.state, "returning")))
        .orderBy(asc(payouts.createdAt), asc(payouts.id))
        .limit(1);
      return row ? toRecord(row) : null;
    },

    async listForActivity(userId, { after, limit }) {
      const rows = await tx
        .select({ serial: payouts.serial, amount: payouts.amountUsd, bankLabel: payouts.bankLabel, createdAt: payouts.createdAt })
        .from(payouts)
        .where(
          and(
            eq(payouts.userId, userId),
            // Same row-value cursor as receipts: ties on created_at are broken by the unique serial.
            after ? sql`(${payouts.createdAt}, ${payouts.serial}) > (${after.at.toISOString()}::timestamptz, ${after.serial}::text)` : undefined,
          ),
        )
        .orderBy(...(after ? [asc(payouts.createdAt), asc(payouts.serial)] : [desc(payouts.createdAt), desc(payouts.serial)]))
        .limit(limit);
      return rows.map((r): PayoutActivityItem => ({ ...r, amount: usd(r.amount) }));
    },
  };
}
