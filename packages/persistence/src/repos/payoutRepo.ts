import { newId, ngn, TERMINAL_PAYOUT_STATES, usd, type PayoutState } from "@settle/contracts";
import type { PayoutActivityItem, PayoutPatch, PayoutRecord, PayoutRepo } from "@settle/ports";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Tx } from "../db.js";
import { payoutEvents, payoutQuotes, payouts, users } from "../schema/index.js";

type Row = typeof payouts.$inferSelect;

/** The `payout_events` marker `markReviewFlagged` writes. */
const REVIEW_FLAGGED = "review_flagged";
/** Not on their way any more (or already known to be coming back): never told they are slow. */
const NOT_SLOW: readonly PayoutState[] = [...TERMINAL_PAYOUT_STATES, "returning"];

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
  lateScanFromBlock: r.lateScanFromBlock,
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

    async listActive(states, limit, after) {
      if (states.length === 0) return [];
      const rows = await tx
        .select()
        .from(payouts)
        .where(
          and(
            inArray(payouts.state, [...states]),
            after ? sql`(${payouts.updatedAt}, ${payouts.id}) > (${after.updatedAt.toISOString()}::timestamptz, ${after.id}::uuid)` : undefined,
          ),
        )
        .orderBy(asc(payouts.updatedAt), asc(payouts.id))
        .limit(limit);
      return rows.map(toRecord);
    },

    async listSlow(createdBefore, limit) {
      const rows = await tx
        .select()
        .from(payouts)
        .where(and(isNull(payouts.slowNotifiedAt), notInArray(payouts.state, [...NOT_SLOW]), lte(payouts.createdAt, createdBefore)))
        .orderBy(asc(payouts.createdAt), asc(payouts.id))
        .limit(limit);
      return rows.map(toRecord);
    },

    async markSlowNotified(id, at) {
      const rows = await tx
        .update(payouts)
        .set({ slowNotifiedAt: at })
        .where(and(eq(payouts.id, id), isNull(payouts.slowNotifiedAt)))
        .returning({ id: payouts.id });
      return rows.length === 1;
    },

    async listStuck(state, enteredBefore, limit) {
      // When it entered `state`: its latest event into it from another state.
      const entered = sql`(select max(e.at) from ${payoutEvents} e
        where e.payout_id = ${payouts.id} and e.to_state = ${state} and e.from_state is distinct from ${state})`;
      const flagged = sql`exists (select 1 from ${payoutEvents} m
        where m.payout_id = ${payouts.id} and m.to_state = ${state} and m.event->>'t' = ${REVIEW_FLAGGED})`;
      const rows = await tx
        .select()
        .from(payouts)
        .where(and(eq(payouts.state, state), sql`${entered} < ${enteredBefore.toISOString()}::timestamptz`, sql`not ${flagged}`))
        .orderBy(asc(payouts.updatedAt), asc(payouts.id))
        .limit(limit);
      return rows.map(toRecord);
    },

    async listFrozenHeld(enteredBefore, limit) {
      // When it entered its current state, and whether it was flagged in it, as in `listStuck`.
      const entered = sql`(select max(e.at) from ${payoutEvents} e
        where e.payout_id = ${payouts.id} and e.to_state = ${payouts.state} and e.from_state is distinct from ${payouts.state})`;
      const flagged = sql`exists (select 1 from ${payoutEvents} m
        where m.payout_id = ${payouts.id} and m.to_state = ${payouts.state} and m.event->>'t' = ${REVIEW_FLAGGED})`;
      const rows = await tx
        .select({ p: payouts })
        .from(payouts)
        .innerJoin(users, eq(users.id, payouts.userId))
        .where(
          and(
            inArray(payouts.state, ["reserved", "initiated"]),
            isNotNull(users.frozenAt),
            sql`${entered} < ${enteredBefore.toISOString()}::timestamptz`,
            sql`not ${flagged}`,
          ),
        )
        .orderBy(asc(payouts.updatedAt), asc(payouts.id))
        .limit(limit);
      return rows.map((row) => toRecord(row.p));
    },

    async markReviewFlagged(id, state, at) {
      // The row lock serialises two flaggers: the second sees the first one's marker.
      const [cur] = await tx.select({ id: payouts.id }).from(payouts).where(and(eq(payouts.id, id), eq(payouts.state, state))).for("update");
      if (!cur) return false;
      const [marked] = await tx
        .select({ id: payoutEvents.id })
        .from(payoutEvents)
        .where(and(eq(payoutEvents.payoutId, id), eq(payoutEvents.toState, state), sql`${payoutEvents.event}->>'t' = ${REVIEW_FLAGGED}`))
        .limit(1);
      if (marked) return false;
      await tx.insert(payoutEvents).values({ id: newId(), payoutId: id, at, fromState: state, toState: state, event: { t: REVIEW_FLAGGED } });
      return true;
    },

    async listFailedSince(reasons, since, limit, after) {
      const matches: SQL[] = [
        ...(reasons.exact.length > 0 ? [inArray(payouts.failureReason, [...reasons.exact])] : []),
        ...reasons.prefixes.map((prefix) => sql`starts_with(${payouts.failureReason}, ${prefix})`),
      ];
      if (matches.length === 0) return [];
      const rows = await tx
        .select()
        .from(payouts)
        .where(
          and(
            eq(payouts.state, "failed"),
            or(...matches),
            gte(payouts.updatedAt, since),
            after ? sql`(${payouts.updatedAt}, ${payouts.id}) > (${after.updatedAt.toISOString()}::timestamptz, ${after.id}::uuid)` : undefined,
          ),
        )
        .orderBy(asc(payouts.updatedAt), asc(payouts.id))
        .limit(limit);
      return rows.map(toRecord);
    },

    async setLateScanFrom(id, block) {
      await tx
        .update(payouts)
        .set({ lateScanFromBlock: sql`greatest(coalesce(${payouts.lateScanFromBlock}, 0), ${block.toString()}::numeric)` as unknown as bigint })
        .where(eq(payouts.id, id));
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
        .select({ serial: payouts.serial, amount: payouts.amountUsd, bankLabel: payouts.bankLabel, state: payouts.state, createdAt: payouts.createdAt })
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
