import { newId, usd } from "@settle/contracts";
import type { CaseKind, ComplianceRepo, DeclaredAddress, IdKind, IdentityCheck } from "@settle/ports";
import { and, asc, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import type { FieldCipher } from "../crypto/fieldCipher.js";
import type { Tx } from "../db.js";
import { complianceCases, deposits, identityChecks, limitNotices, opsAudit, receiveNotices, usersKyc, verifiedIds } from "../schema/index.js";

/** FieldCipher labels (bound as AAD: a value opens only under its own label). */
const LABEL = {
  bvn: "users_kyc.bvn",
  nin: "users_kyc.nin",
  address: "users_kyc.address",
  checkNumber: "identity_checks.number",
} as const;

/** Statuses that still move; every other status is final (a trigger enforces it too). */
const UNDECIDED = ["pending", "screen_review", "review"] as const;

const LAGOS_DAY = /^\d{4}-\d{2}-\d{2}$/;
function lagosDay(day: string): string {
  if (!LAGOS_DAY.test(day)) throw new Error("A Lagos day must be YYYY-MM-DD");
  return day;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A case that opened in this transaction: alerted only once the transaction commits (see uow.ts). */
export type CaseOpened = { caseId: string; kind: CaseKind };

/**
 * ID numbers and addresses are sealed on write and opened on read: callers never see sealed values.
 * `onCaseOpened` collects the cases this transaction opened, for the alert after commit.
 */
export function createComplianceRepo(tx: Tx, cipher: FieldCipher, onCaseOpened: (c: CaseOpened) => void): ComplianceRepo {
  const openNumber = (sealed: string | null) => (sealed === null ? null : cipher.open(sealed, LABEL.checkNumber));
  const toCheck = (r: typeof identityChecks.$inferSelect): IdentityCheck => ({
    id: r.id,
    userId: r.userId,
    purpose: r.purpose,
    kind: r.kind,
    number: openNumber(r.numberSealed),
    providerRef: r.providerRef,
    status: r.status,
    createdAt: r.createdAt,
    decidedAt: r.decidedAt,
  });

  return {
    async getKyc(userId) {
      const [row] = await tx.select().from(usersKyc).where(eq(usersKyc.userId, userId));
      if (!row) return null;
      return {
        bvn: row.bvnSealed === null ? null : cipher.open(row.bvnSealed, LABEL.bvn),
        nin: row.ninSealed === null ? null : cipher.open(row.ninSealed, LABEL.nin),
        address: row.addressSealed === null ? null : (JSON.parse(cipher.open(row.addressSealed, LABEL.address)) as DeclaredAddress),
        updatedAt: row.updatedAt,
      };
    },

    async setIdNumber(userId, kind: IdKind, number, now) {
      const sealed = cipher.seal(number, LABEL[kind]);
      const bidx = cipher.index(number);
      const cols = kind === "bvn" ? { bvnSealed: sealed, bvnBidx: bidx } : { ninSealed: sealed, ninBidx: bidx };
      const stored = kind === "bvn" ? usersKyc.bvnBidx : usersKyc.ninBidx;
      // The same number again keeps the stored value; a different one reaches the set-once trigger and throws.
      await tx
        .insert(usersKyc)
        .values({ userId, ...cols, updatedAt: now })
        .onConflictDoUpdate({ target: usersKyc.userId, set: { ...cols, updatedAt: now }, setWhere: sql`${stored} is distinct from ${bidx}` });
    },

    async setAddress(userId, address, now) {
      const addressSealed = cipher.seal(JSON.stringify(address), LABEL.address);
      await tx
        .insert(usersKyc)
        .values({ userId, addressSealed, updatedAt: now })
        .onConflictDoUpdate({ target: usersKyc.userId, set: { addressSealed, updatedAt: now } });
    },

    async claimVerifiedId(kind, number, userId, now) {
      const numberBidx = cipher.index(number);
      // Only the number's own key is absorbed: a second, different number of this kind for the user still throws.
      const rows = await tx
        .insert(verifiedIds)
        .values({ kind, numberBidx, userId, verifiedAt: now })
        .onConflictDoNothing({ target: [verifiedIds.kind, verifiedIds.numberBidx] })
        .returning({ userId: verifiedIds.userId });
      if (rows.length === 1) return "claimed";
      const [held] = await tx
        .select({ userId: verifiedIds.userId })
        .from(verifiedIds)
        .where(and(eq(verifiedIds.kind, kind), eq(verifiedIds.numberBidx, numberBidx)));
      return held?.userId === userId ? "already_mine" : "taken";
    },

    async insertCheck(c) {
      if ((c.kind === "document") !== (c.number === null)) throw new Error("An ID check carries its number; a document check has none");
      await tx.insert(identityChecks).values({
        id: c.id,
        userId: c.userId,
        purpose: c.purpose,
        kind: c.kind,
        numberSealed: c.number === null ? null : cipher.seal(c.number, LABEL.checkNumber),
        numberBidx: c.number === null ? null : cipher.index(c.number),
        providerRef: c.providerRef,
        status: c.status,
        createdAt: c.createdAt,
        decidedAt: c.decidedAt,
      });
    },

    async decideCheck(id, status, at) {
      if (!UUID.test(id)) return false;
      const rows = await tx
        .update(identityChecks)
        .set({ status, decidedAt: at })
        .where(and(eq(identityChecks.id, id), inArray(identityChecks.status, [...UNDECIDED])))
        .returning({ id: identityChecks.id });
      return rows.length === 1;
    },

    async pendingDocuments(limit) {
      return tx
        .select({ id: identityChecks.id, userId: identityChecks.userId, purpose: identityChecks.purpose, providerRef: identityChecks.providerRef, createdAt: identityChecks.createdAt })
        .from(identityChecks)
        .where(and(eq(identityChecks.kind, "document"), eq(identityChecks.status, "pending")))
        .orderBy(asc(identityChecks.createdAt), asc(identityChecks.id))
        .limit(limit);
    },

    async checkById(id) {
      if (!UUID.test(id)) return null;
      const [row] = await tx.select().from(identityChecks).where(eq(identityChecks.id, id));
      return row ? toCheck(row) : null;
    },

    async countChecksSince(userId, kinds, since) {
      if (kinds.length === 0) return 0;
      const [row] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(identityChecks)
        .where(and(eq(identityChecks.userId, userId), inArray(identityChecks.kind, kinds), gte(identityChecks.createdAt, since)));
      return row?.n ?? 0;
    },

    async pendingCheckOf(userId) {
      const [row] = await tx
        .select({ checkId: identityChecks.id, since: identityChecks.createdAt })
        .from(identityChecks)
        .where(and(eq(identityChecks.userId, userId), eq(identityChecks.status, "pending")))
        .orderBy(desc(identityChecks.createdAt), desc(identityChecks.id))
        .limit(1);
      return row ?? null;
    },

    async openCase(c) {
      const rows = await tx
        .insert(complianceCases)
        .values({ id: c.id, userId: c.userId, kind: c.kind, subjectId: c.subjectId, status: "open", openedAt: c.openedAt, note: c.note ?? null })
        .onConflictDoNothing({ target: [complianceCases.userId, complianceCases.kind, complianceCases.subjectId], where: sql`status = 'open'` })
        .returning({ id: complianceCases.id });
      if (rows.length === 0) return false;
      onCaseOpened({ caseId: c.id, kind: c.kind });
      return true;
    },

    async listCases(status) {
      const q = tx.select().from(complianceCases);
      const rows = await (status ? q.where(eq(complianceCases.status, status)) : q).orderBy(asc(complianceCases.openedAt), asc(complianceCases.id));
      return rows.map((r) => ({ ...r }));
    },

    async openCasesOf(userId) {
      return tx
        .select({ id: complianceCases.id, kind: complianceCases.kind })
        .from(complianceCases)
        .where(and(eq(complianceCases.userId, userId), eq(complianceCases.status, "open")))
        .orderBy(asc(complianceCases.openedAt), asc(complianceCases.id));
    },

    async closeCase(id, by, note, at) {
      if (!UUID.test(id)) return false;
      const rows = await tx
        .update(complianceCases)
        .set({ status: "closed", closedAt: at, closedBy: by, note })
        .where(and(eq(complianceCases.id, id), eq(complianceCases.status, "open")))
        .returning({ id: complianceCases.id });
      return rows.length === 1;
    },

    async audit(row) {
      await tx.insert(opsAudit).values({ id: newId(), ...row });
    },

    async markLimitNotice(userId, day, kind) {
      const rows = await tx
        .insert(limitNotices)
        .values({ userId, lagosDay: lagosDay(day), kind })
        .onConflictDoNothing()
        .returning({ userId: limitNotices.userId });
      return rows.length === 1;
    },

    async markReceiveNotice(userId, day) {
      const rows = await tx
        .insert(receiveNotices)
        .values({ userId, lagosDay: lagosDay(day) })
        .onConflictDoNothing()
        .returning({ userId: receiveNotices.userId });
      return rows.length === 1;
    },

    async receivedSince(userId, since) {
      const [row] = await tx
        .select({ total: sql<string>`coalesce(sum(${deposits.amount}), 0)::text` })
        .from(deposits)
        .where(
          and(
            eq(deposits.userId, userId),
            eq(deposits.status, "credited"),
            gte(deposits.createdAt, since),
            // A Settle-origin credit (a send) is never money received from outside, linked yet or not.
            eq(deposits.fromSettle, false),
            isNull(deposits.transferId),
          ),
        );
      return usd(BigInt(row?.total ?? "0"));
    },
  };
}
