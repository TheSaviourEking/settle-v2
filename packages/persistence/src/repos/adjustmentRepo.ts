import { usd } from "@settle/contracts";
import type { Adjustment, AdjustmentRepo, StoredAdjustmentSpec } from "@settle/ports";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { adjustments } from "../schema/index.js";
import { UUID } from "./uuid.js";

/** jsonb holds no bigint: the amount is stored as a decimal string (a CHECK ties it to the amount column). */
const specToJson = (spec: StoredAdjustmentSpec): Record<string, string> =>
  Object.fromEntries(Object.entries(spec).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : String(v)]));

const specFromJson = (j: Record<string, string>): StoredAdjustmentSpec => {
  const amount = j["amount"];
  if (amount === undefined || !/^[0-9]+$/.test(amount)) throw new Error("stored adjustment spec has no amount");
  return { ...j, amount: usd(BigInt(amount)) } as StoredAdjustmentSpec;
};

export const toAdjustment = (r: typeof adjustments.$inferSelect): Adjustment => ({
  id: r.id,
  serial: r.serial,
  template: r.template,
  spec: specFromJson(r.spec),
  amount: usd(r.amount),
  userId: r.userId,
  reconCaseId: r.reconCaseId,
  reversesId: r.reversesId,
  reason: r.reason,
  proposedBy: r.proposedBy,
  proposedAt: r.proposedAt,
  status: r.status,
  decidedBy: r.decidedBy,
  decidedAt: r.decidedAt,
  decisionNote: r.decisionNote,
  entryId: r.entryId,
});

export function createAdjustmentRepo(tx: Tx): AdjustmentRepo {
  return {
    async propose(a) {
      const spec = a.spec;
      const specUser = "userId" in spec ? spec.userId : null;
      const [row] = await tx
        .insert(adjustments)
        .values({
          id: a.id,
          template: spec.template,
          spec: specToJson(spec),
          amount: spec.amount,
          userId: a.userId === undefined ? specUser : a.userId,
          reconCaseId: a.reconCaseId ?? null,
          reversesId: spec.template === "reverse" ? spec.of : null,
          reason: a.reason,
          proposedBy: a.proposedBy,
          proposedAt: a.proposedAt,
        })
        .returning({ id: adjustments.id, serial: adjustments.serial });
      if (!row) throw new Error("adjustment insert returned nothing");
      return row;
    },

    async get(idOrSerial) {
      const where = UUID.test(idOrSerial) ? eq(adjustments.id, idOrSerial) : eq(adjustments.serial, idOrSerial);
      const [r] = await tx.select().from(adjustments).where(where);
      return r ? toAdjustment(r) : null;
    },

    async list(f) {
      const rows = await tx
        .select()
        .from(adjustments)
        .where(f.status ? eq(adjustments.status, f.status) : undefined)
        .orderBy(desc(adjustments.proposedAt), desc(adjustments.id));
      return rows.map(toAdjustment);
    },

    async forUpdate(serial) {
      const [r] = await tx.select().from(adjustments).where(eq(adjustments.serial, serial)).for("update");
      return r ? toAdjustment(r) : null;
    },

    async liveReversalOf(id) {
      const [r] = await tx
        .select()
        .from(adjustments)
        .where(and(eq(adjustments.reversesId, id), inArray(adjustments.status, ["proposed", "approved"])));
      return r ? toAdjustment(r) : null;
    },

    async proposedForCase(caseId) {
      const [r] = await tx
        .select()
        .from(adjustments)
        .where(and(eq(adjustments.reconCaseId, caseId), eq(adjustments.status, "proposed")))
        .orderBy(desc(adjustments.proposedAt), desc(adjustments.id))
        .limit(1);
      return r ? toAdjustment(r) : null;
    },

    async heldSurplusForCase(caseId) {
      const reversed = sql`exists (select 1 from adjustments r where r.reverses_id = ${adjustments.id} and r.status = 'approved')`;
      const [r] = await tx
        .select()
        .from(adjustments)
        .where(and(eq(adjustments.reconCaseId, caseId), eq(adjustments.status, "approved"), eq(adjustments.template, "holder_surplus"), sql`not ${reversed}`))
        .orderBy(desc(adjustments.proposedAt), desc(adjustments.id))
        .limit(1);
      return r ? toAdjustment(r) : null;
    },

    async suspenseHeldForCase(caseId) {
      if (!UUID.test(caseId)) return 0n;
      // Suspense is credit-normal: a credit (negative posting) puts money in.
      const [r] = await tx.execute<{ held: string }>(sql`
        select coalesce(-sum(p.amount), 0)::text as held
        from adjustments a join postings p on p.entry_id = a.entry_id
        where a.recon_case_id = ${caseId}::uuid and a.status = 'approved' and p.account_key = 'settle:suspense'`);
      return BigInt(r?.held ?? "0");
    },

    async decide(id, d) {
      const rows = await tx
        .update(adjustments)
        .set({ status: d.status, decidedBy: d.by, decidedAt: d.at, decisionNote: d.note })
        .where(and(eq(adjustments.id, id), eq(adjustments.status, "proposed")))
        .returning({ id: adjustments.id });
      return rows.length === 1;
    },

    async setEntry(id, entryId) {
      const rows = await tx
        .update(adjustments)
        .set({ entryId })
        .where(and(eq(adjustments.id, id), eq(adjustments.status, "approved"), isNull(adjustments.entryId)))
        .returning({ id: adjustments.id });
      return rows.length === 1;
    },
  };
}
