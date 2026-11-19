import { usd } from "@settle/contracts";
import type { PayoutRepo } from "@settle/ports";
import { and, eq, gte, notInArray, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { payoutQuotes, payouts } from "../schema/index.js";

export function createPayoutRepo(tx: Tx): PayoutRepo {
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
  };
}
