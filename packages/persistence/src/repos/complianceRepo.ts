import { newId, usd } from "@settle/contracts";
import type { CaseKind, ComplianceRepo, DeclaredAddress, IdKind, IdentityCheck } from "@settle/ports";
import { and, asc, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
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
    pairCheckId: r.pairCheckId,
    confirmVerdict: r.confirmVerdict,
  });

  const storedBidx = async (userId: string, kind: IdKind): Promise<string | null> => {
    const [row] = await tx.select({ bvn: usersKyc.bvnBidx, nin: usersKyc.ninBidx }).from(usersKyc).where(eq(usersKyc.userId, userId));
    return row?.[kind] ?? null;
  };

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
      // Only an empty slot is filled: a stored number is never rewritten (the set-once trigger would refuse it).
      const rows = await tx
        .insert(usersKyc)
        .values({ userId, ...cols, updatedAt: now })
        .onConflictDoUpdate({ target: usersKyc.userId, set: { ...cols, updatedAt: now }, setWhere: sql`${stored} is null` })
        .returning({ userId: usersKyc.userId });
      if (rows.length === 1) return "stored";
      return (await storedBidx(userId, kind)) === bidx ? "stored" : "already_set";
    },

    async idNumberMatches(userId, kind, number) {
      const have = await storedBidx(userId, kind);
      if (have === null) return "none";
      return have === cipher.index(number) ? "match" : "differs";
    },

    async kycStatus(userId) {
      const [row] = await tx
        .select({
          hasBvn: sql<boolean>`${usersKyc.bvnBidx} is not null`,
          hasNin: sql<boolean>`${usersKyc.ninBidx} is not null`,
          hasAddress: sql<boolean>`${usersKyc.addressSealed} is not null`,
        })
        .from(usersKyc)
        .where(eq(usersKyc.userId, userId));
      return row ?? { hasBvn: false, hasNin: false, hasAddress: false };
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
      // Both keys are absorbed: the number's (one ID, one account) and the user's (one number per kind).
      const rows = await tx
        .insert(verifiedIds)
        .values({ kind, numberBidx, userId, verifiedAt: now })
        .onConflictDoNothing()
        .returning({ userId: verifiedIds.userId });
      if (rows.length === 1) return "claimed";
      const [held] = await tx
        .select({ userId: verifiedIds.userId })
        .from(verifiedIds)
        .where(and(eq(verifiedIds.kind, kind), eq(verifiedIds.numberBidx, numberBidx)));
      if (!held) return "already_set"; // the user holds another number of this kind
      return held.userId === userId ? "already_mine" : "taken";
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
        pairCheckId: c.pairCheckId,
        confirmVerdict: c.confirmVerdict,
      });
    },

    async decideCheck(id, status, at) {
      if (!UUID.test(id)) return false;
      const rows = await tx
        .update(identityChecks)
        // decided_at is set exactly when the status becomes final.
        .set({ status, decidedAt: (UNDECIDED as readonly string[]).includes(status) ? null : at })
        .where(and(eq(identityChecks.id, id), inArray(identityChecks.status, [...UNDECIDED])))
        .returning({ id: identityChecks.id });
      return rows.length === 1;
    },

    async pendingDocuments(limit, after) {
      if (after && !UUID.test(after.id)) return [];
      return tx
        .select({ id: identityChecks.id, userId: identityChecks.userId, purpose: identityChecks.purpose, providerRef: identityChecks.providerRef, createdAt: identityChecks.createdAt })
        .from(identityChecks)
        .where(
          and(
            eq(identityChecks.kind, "document"),
            eq(identityChecks.status, "pending"),
            after ? sql`(${identityChecks.createdAt}, ${identityChecks.id}) > (${after.createdAt.toISOString()}::timestamptz, ${after.id}::uuid)` : undefined,
          ),
        )
        .orderBy(asc(identityChecks.createdAt), asc(identityChecks.id))
        .limit(limit);
    },

    async bvnOutcomesSince(since) {
      const [row] = await tx
        .select({
          answered: sql<number>`count(*)::int`,
          notFound: sql<number>`(count(*) filter (where ${identityChecks.status} = 'not_found'))::int`,
        })
        .from(identityChecks)
        .where(and(eq(identityChecks.kind, "bvn"), gte(identityChecks.createdAt, since), sql`${identityChecks.status} <> 'pending'`));
      return { answered: row?.answered ?? 0, notFound: row?.notFound ?? 0 };
    },

    async checkById(id) {
      if (!UUID.test(id)) return null;
      const [row] = await tx.select().from(identityChecks).where(eq(identityChecks.id, id));
      return row ? toCheck(row) : null;
    },

    async pairOf(checkId) {
      if (!UUID.test(checkId)) return null;
      const [row] = await tx.select().from(identityChecks).where(eq(identityChecks.pairCheckId, checkId));
      return row ? toCheck(row) : null;
    },

    async countChecksSince(userId, purpose, kinds, since) {
      if (kinds.length === 0) return 0;
      const [row] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(identityChecks)
        // A paired BVN row is part of its NIN row's try (D6): tries, not calls.
        .where(
          and(
            eq(identityChecks.userId, userId),
            eq(identityChecks.purpose, purpose),
            inArray(identityChecks.kind, kinds),
            gte(identityChecks.createdAt, since),
            isNull(identityChecks.pairCheckId),
          ),
        );
      return row?.n ?? 0;
    },

    async hasApprovedTier3Document(userId) {
      const rows = await tx
        .select({ id: identityChecks.id })
        .from(identityChecks)
        .where(and(eq(identityChecks.userId, userId), eq(identityChecks.kind, "document"), eq(identityChecks.purpose, "tier3"), eq(identityChecks.status, "approved")))
        .limit(1);
      return rows.length === 1;
    },

    async pendingCheckOf(userId) {
      const [row] = await tx
        .select({ checkId: identityChecks.id, since: identityChecks.createdAt })
        .from(identityChecks)
        // A tier check only: a recovery check is never the user's pending verification.
        .where(and(eq(identityChecks.userId, userId), eq(identityChecks.status, "pending"), inArray(identityChecks.purpose, ["tier2", "tier3"])))
        .orderBy(desc(identityChecks.createdAt), desc(identityChecks.id))
        .limit(1);
      return row ?? null;
    },

    async latestTierCheck(userId) {
      const [row] = await tx
        .select({ checkId: identityChecks.id, purpose: identityChecks.purpose, kind: identityChecks.kind, status: identityChecks.status, providerRef: identityChecks.providerRef })
        .from(identityChecks)
        .where(and(eq(identityChecks.userId, userId), isNull(identityChecks.pairCheckId), inArray(identityChecks.purpose, ["tier2", "tier3"])))
        .orderBy(desc(identityChecks.createdAt), desc(identityChecks.id))
        .limit(1);
      return row ? { ...row, purpose: row.purpose === "tier3" ? "tier3" : "tier2" } : null;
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
        .select({ id: complianceCases.id, kind: complianceCases.kind, subjectId: complianceCases.subjectId })
        .from(complianceCases)
        .where(and(eq(complianceCases.userId, userId), eq(complianceCases.status, "open")))
        .orderBy(asc(complianceCases.openedAt), asc(complianceCases.id));
    },

    async caseExists(userId, kind, subjectId) {
      const rows = await tx
        .select({ id: complianceCases.id })
        .from(complianceCases)
        .where(and(eq(complianceCases.userId, userId), eq(complianceCases.kind, kind), eq(complianceCases.subjectId, subjectId)))
        .limit(1);
      return rows.length === 1;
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
      // Column by column: a caller's wider actor (an AdminActor's role, name or session) never reaches the row.
      await tx.insert(opsAudit).values({
        id: newId(),
        at: row.at,
        actor: row.actor,
        action: row.action,
        subjectId: row.subjectId,
        note: row.note,
        adminId: row.adminId ?? null,
        category: row.category ?? null,
        target: row.target ?? null,
        before: row.before ?? null,
        after: row.after ?? null,
        requestId: row.requestId ?? null,
        auth: row.auth ?? null,
      });
    },

    async audited(action, subjectId) {
      const rows = await tx
        .select({ id: opsAudit.id })
        .from(opsAudit)
        // `starts_with` treats the action literally (no LIKE wildcards).
        .where(and(or(eq(opsAudit.action, action), sql`starts_with(${opsAudit.action}, ${`${action}:`})`), eq(opsAudit.subjectId, subjectId)))
        .limit(1);
      return rows.length === 1;
    },

    async lastAuditAt(action, subjectId) {
      const [row] = await tx
        .select({ at: sql<Date | string | null>`max(${opsAudit.at})` })
        .from(opsAudit)
        .where(and(eq(opsAudit.action, action), eq(opsAudit.subjectId, subjectId)));
      return row?.at ? new Date(row.at) : null;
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

    async receivedSince(userId, since, before) {
      const [row] = await tx
        .select({ total: sql<string>`coalesce(sum(${deposits.amount}), 0)::text` })
        .from(deposits)
        .where(
          and(
            eq(deposits.userId, userId),
            eq(deposits.status, "credited"),
            gte(deposits.createdAt, since),
            before === undefined ? undefined : lt(deposits.createdAt, before),
            // A Settle-origin credit (a send) is never money received from outside, linked yet or not.
            eq(deposits.fromSettle, false),
            isNull(deposits.transferId),
            // A cash-out coming back is the user's own money returning, not money received.
            isNull(deposits.payoutId),
          ),
        );
      return usd(BigInt(row?.total ?? "0"));
    },
  };
}
