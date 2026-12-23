import type { ContactChange, ContactRef, RecoveryAttempt, RecoveryAttemptPatch, RecoveryRepo } from "@settle/ports";
import { and, asc, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { FieldCipher } from "../crypto/fieldCipher.js";
import type { Tx } from "../db.js";
import { bankAccounts, contactChanges, identityChecks, recoveryAttempts, users } from "../schema/index.js";

/** FieldCipher labels (bound as AAD: a value opens only under its own label). */
const LABEL = {
  attemptContact: "recovery_attempts.new_contact",
  oldContacts: "contact_changes.old_contacts",
  newContact: "contact_changes.new_contact",
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A step-1 bank account as recovery keys its limits (`recovery_attempts.bank_key`): the bank code and the account
 * number's blind index, the keying `bank_accounts` uses. Never the number itself. The bank step stores it, and the
 * ops CLI finds a bank account's recovery limits by it (`ops:recovery:reset-bank`): the one place it is computed.
 */
export const recoveryBankKey = (cipher: FieldCipher, bankCode: string, accountNumber: string): string => `${bankCode}:${cipher.index(accountNumber)}`;

/** Contacts are sealed on write and opened on read: callers never see sealed values. */
export function createRecoveryRepo(tx: Tx, cipher: FieldCipher): RecoveryRepo {
  const toAttempt = (r: typeof recoveryAttempts.$inferSelect): RecoveryAttempt => ({
    id: r.id,
    userId: r.userId,
    bankAccountId: r.bankAccountId,
    bankKey: r.bankKey,
    step: r.step,
    identityTries: r.identityTries,
    identityPassedAt: r.identityPassedAt,
    documentCheckId: r.documentCheckId,
    newContact:
      r.newContactKind === null || r.newContactValueSealed === null
        ? null
        : { kind: r.newContactKind, value: cipher.open(r.newContactValueSealed, LABEL.attemptContact) },
    codeHmac: r.codeHmac,
    codeExpiresAt: r.codeExpiresAt,
    codeAttempts: r.codeAttempts,
    expiresAt: r.expiresAt,
    createdAt: r.createdAt,
    releasedAt: r.releasedAt,
  });

  const toChange = (r: typeof contactChanges.$inferSelect): ContactChange => ({
    id: r.id,
    userId: r.userId,
    attemptId: r.attemptId,
    oldContacts: JSON.parse(cipher.open(r.oldContactsSealed, LABEL.oldContacts)) as ContactRef[],
    newContact: { kind: r.newContactKind, value: cipher.open(r.newContactSealed, LABEL.newContact) },
    notMeTokenSha256: r.notMeTokenSha256,
    notMeExpiresAt: r.notMeExpiresAt,
    holdUntil: r.holdUntil,
    createdAt: r.createdAt,
    undoneAt: r.undoneAt,
  });

  const live = (tokenSha256: string, now: Date) =>
    and(eq(recoveryAttempts.tokenSha256, tokenSha256), gt(recoveryAttempts.expiresAt, now), ne(recoveryAttempts.step, "dead"));

  return {
    async insertAttempt(a) {
      await tx.insert(recoveryAttempts).values({ id: a.id, tokenSha256: a.tokenSha256, step: "bank", expiresAt: a.expiresAt, createdAt: a.createdAt });
    },

    async attemptByToken(tokenSha256, now) {
      const [row] = await tx.select().from(recoveryAttempts).where(live(tokenSha256, now));
      return row ? toAttempt(row) : null;
    },

    async attemptByTokenForUpdate(tokenSha256, now) {
      const [row] = await tx.select().from(recoveryAttempts).where(live(tokenSha256, now)).for("update");
      return row ? toAttempt(row) : null;
    },

    async attemptById(id) {
      if (!UUID.test(id)) return null;
      const [row] = await tx.select().from(recoveryAttempts).where(eq(recoveryAttempts.id, id));
      return row ? toAttempt(row) : null;
    },

    async attemptByDocumentCheck(checkId) {
      if (!UUID.test(checkId)) return null;
      const [row] = await tx.select().from(recoveryAttempts).where(eq(recoveryAttempts.documentCheckId, checkId));
      return row ? toAttempt(row) : null;
    },

    async awaitingCompletion(limit, at) {
      const approved = tx
        .select({ id: identityChecks.id })
        .from(identityChecks)
        .where(and(eq(identityChecks.id, recoveryAttempts.documentCheckId), eq(identityChecks.status, "approved")));
      const now = at.now.toISOString();
      // Held for a time (`finishRecovery`'s `recent_change` and `after_not_me`): such an attempt answers without
      // changing anything until its hold ends, so it is left out until then and never fills a pass. One past the
      // 7-day bound is kept: the sweep moves it to `dead`.
      const recentChange = sql`exists (
        select 1 from (
          select cc.attempt_id, cc.hold_until from contact_changes cc
          where cc.user_id = ${recoveryAttempts.userId} and cc.undone_at is null
          order by cc.id desc limit 1
        ) latest
        where latest.attempt_id <> ${recoveryAttempts.id} and latest.hold_until > ${now}::timestamptz)`;
      const afterNotMe = sql`(${recoveryAttempts.releasedAt} is null and exists (
        select 1 from contact_changes cc
        where cc.user_id = ${recoveryAttempts.userId} and cc.undone_at > ${now}::timestamptz - make_interval(secs => ${at.notMeTtlSeconds})))`;
      const tooOld = sql`${recoveryAttempts.createdAt} < ${now}::timestamptz - make_interval(secs => ${at.maxAgeMs / 1000})`;
      // A frozen user's attempts are held for ops (they answer without changing anything), so they come last and
      // never fill a pass ahead of the others. One whose completion threw waits until `sweep_after`.
      const rows = await tx
        .select({ id: recoveryAttempts.id })
        .from(recoveryAttempts)
        .leftJoin(users, eq(users.id, recoveryAttempts.userId))
        .where(
          and(
            eq(recoveryAttempts.step, "awaiting_review"),
            or(isNotNull(recoveryAttempts.identityPassedAt), exists(approved)),
            sql`(${recoveryAttempts.sweepAfter} is null or ${recoveryAttempts.sweepAfter} <= ${now}::timestamptz)`,
            sql`(${tooOld} or not (${recentChange} or ${afterNotMe}))`,
          ),
        )
        .orderBy(sql`${users.frozenAt} is not null`, asc(recoveryAttempts.createdAt), asc(recoveryAttempts.id))
        .limit(limit);
      return rows.map((r) => r.id);
    },

    async deferSweep(id, until) {
      if (!UUID.test(id)) return;
      await tx.update(recoveryAttempts).set({ sweepAfter: until }).where(eq(recoveryAttempts.id, id));
    },

    async attemptSummariesOf(userId, steps) {
      if (!UUID.test(userId) || steps.length === 0) return [];
      const rows = await tx
        .select({ id: recoveryAttempts.id, step: recoveryAttempts.step, createdAt: recoveryAttempts.createdAt, documentCheckId: recoveryAttempts.documentCheckId })
        .from(recoveryAttempts)
        .where(and(eq(recoveryAttempts.userId, userId), inArray(recoveryAttempts.step, [...steps])))
        .orderBy(asc(recoveryAttempts.createdAt), asc(recoveryAttempts.id));
      return rows.map((r) => ({ id: r.id, step: r.step, createdAt: r.createdAt, route: r.documentCheckId === null ? ("identity" as const) : ("document" as const) }));
    },

    async endAttemptsOf(userId, steps) {
      if (!UUID.test(userId) || steps.length === 0) return 0;
      const rows = await tx
        .update(recoveryAttempts)
        .set({ step: "dead" })
        .where(and(eq(recoveryAttempts.userId, userId), inArray(recoveryAttempts.step, [...steps])))
        .returning({ id: recoveryAttempts.id });
      return rows.length;
    },

    async releaseAttempt(id, at) {
      if (!UUID.test(id)) return false;
      const rows = await tx
        .update(recoveryAttempts)
        .set({ releasedAt: at })
        .where(and(eq(recoveryAttempts.id, id), eq(recoveryAttempts.step, "awaiting_review"), isNull(recoveryAttempts.releasedAt)))
        .returning({ id: recoveryAttempts.id });
      return rows.length === 1;
    },

    async releasedWaiting(userId, startedAfter) {
      if (!UUID.test(userId)) return false;
      const [row] = await tx
        .select({ id: recoveryAttempts.id })
        .from(recoveryAttempts)
        .where(and(eq(recoveryAttempts.userId, userId), eq(recoveryAttempts.step, "awaiting_review"), isNotNull(recoveryAttempts.releasedAt), gte(recoveryAttempts.createdAt, startedAfter)))
        .limit(1);
      return row !== undefined;
    },

    async advanceAttempt(id, fromStep, patch: RecoveryAttemptPatch) {
      if (!UUID.test(id)) return false;
      const { newContact, bank, ...rest } = patch;
      const set: Partial<typeof recoveryAttempts.$inferInsert> = { ...rest };
      // The same keying as bank_accounts (bank code and blind index): the number itself is never stored here.
      if (bank !== undefined) set.bankKey = recoveryBankKey(cipher, bank.bankCode, bank.accountNumber);
      if (newContact !== undefined) {
        set.newContactKind = newContact?.kind ?? null;
        set.newContactValueSealed = newContact === null ? null : cipher.seal(newContact.value, LABEL.attemptContact);
      }
      const from = typeof fromStep === "string" ? [fromStep] : [...fromStep];
      if (from.length === 0) return false;
      if (Object.keys(set).length === 0) {
        // Nothing to change: still answer whether the attempt is at the step.
        const [row] = await tx.select({ id: recoveryAttempts.id }).from(recoveryAttempts).where(and(eq(recoveryAttempts.id, id), inArray(recoveryAttempts.step, from)));
        return row !== undefined;
      }
      const rows = await tx
        .update(recoveryAttempts)
        .set(set)
        .where(and(eq(recoveryAttempts.id, id), inArray(recoveryAttempts.step, from)))
        .returning({ id: recoveryAttempts.id });
      return rows.length === 1;
    },

    async bankAccountOwners(bankCode, accountNumber) {
      return tx
        .select({ userId: bankAccounts.userId, bankAccountId: bankAccounts.id, accountName: bankAccounts.accountName, verified: bankAccounts.verified })
        .from(bankAccounts)
        .where(and(eq(bankAccounts.bankCode, bankCode), eq(bankAccounts.accountNumberBidx, cipher.index(accountNumber))))
        .orderBy(bankAccounts.createdAt, bankAccounts.id);
    },

    async insertContactChange(c) {
      // Only the one-change-per-attempt race is absorbed; any other conflict (a token hash) still throws.
      const rows = await tx
        .insert(contactChanges)
        .values({
          id: c.id,
          userId: c.userId,
          attemptId: c.attemptId,
          oldContactsSealed: cipher.seal(JSON.stringify(c.oldContacts.map(({ kind, value }) => ({ kind, value }))), LABEL.oldContacts),
          newContactKind: c.newContact.kind,
          newContactSealed: cipher.seal(c.newContact.value, LABEL.newContact),
          newContactBidx: cipher.index(c.newContact.value),
          notMeTokenSha256: c.notMeTokenSha256,
          notMeExpiresAt: c.notMeExpiresAt,
          holdUntil: c.holdUntil,
          createdAt: c.createdAt,
        })
        .onConflictDoNothing({ target: contactChanges.attemptId })
        .returning({ id: contactChanges.id });
      return rows.length === 1;
    },

    async contactChangeByToken(notMeTokenSha256) {
      const [row] = await tx.select().from(contactChanges).where(eq(contactChanges.notMeTokenSha256, notMeTokenSha256));
      return row ? toChange(row) : null;
    },

    async contactChangeById(id) {
      if (!UUID.test(id)) return null;
      const [row] = await tx.select().from(contactChanges).where(eq(contactChanges.id, id));
      return row ? toChange(row) : null;
    },

    async contactChangesOf(userId) {
      if (!UUID.test(userId)) return [];
      const rows = await tx.select().from(contactChanges).where(eq(contactChanges.userId, userId)).orderBy(asc(contactChanges.id));
      return rows.map(toChange);
    },

    async latestContactChange(userId, opts) {
      const mine = eq(contactChanges.userId, userId);
      const [row] = await tx
        .select()
        .from(contactChanges)
        .where(opts?.live ? and(mine, isNull(contactChanges.undoneAt)) : mine)
        .orderBy(desc(contactChanges.id))
        .limit(1);
      return row ? toChange(row) : null;
    },

    async lastUndoneAt(userId) {
      if (!UUID.test(userId)) return null;
      const [row] = await tx
        .select({ at: sql<Date | null>`max(${contactChanges.undoneAt})`.mapWith(contactChanges.undoneAt) })
        .from(contactChanges)
        .where(eq(contactChanges.userId, userId));
      return row?.at ?? null;
    },

    async markUndone(id, at) {
      if (!UUID.test(id)) return false;
      const [row] = await tx
        .update(contactChanges)
        .set({ undoneAt: at })
        .where(and(eq(contactChanges.id, id), isNull(contactChanges.undoneAt)))
        .returning({ id: contactChanges.id });
      return row !== undefined;
    },
  };
}
