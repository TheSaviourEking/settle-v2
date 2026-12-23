import { newId } from "@settle/contracts";
import type { AccountRepo, Privacy } from "@settle/ports";
import { and, count, eq, gt, gte, isNull, ne, sql } from "drizzle-orm";
import type { FieldCipher } from "../crypto/fieldCipher.js";
import type { Tx } from "../db.js";
import { bankAccounts, contacts, deposits, notificationPrefs, receipts, sessions, signupTickets, users, walletAccounts, walletAddresses } from "../schema/index.js";

/** One cent in micro-USD: a credit below it is dust and is never a payment received. */
const RECEIPT_FLOOR = 10_000n;

/** Conflicts are reported as `false` via ON CONFLICT DO NOTHING: a unique violation would abort the transaction. */
const ACCOUNT_NUMBER = "bank_accounts.account_number";

const CASHOUT_PROFILE = { tier: users.tier, walletStatus: users.walletStatus, moneyOutLockedUntil: users.moneyOutLockedUntil, frozenAt: users.frozenAt };

const prefColumns = {
  requests: notificationPrefs.requests,
  limits: notificationPrefs.limits,
  statement: notificationPrefs.statement,
  hideAmounts: notificationPrefs.hideAmounts,
};

/** Bank account numbers are sealed on write and opened on read: callers never see sealed values. */
export function createAccountRepo(tx: Tx, cipher: FieldCipher): AccountRepo {
  /**
   * The user's row lock (FOR NO KEY UPDATE): serialises contact changes for one user, and makes them wait for (and be
   * waited on by) a sign-in, which holds the same row FOR SHARE (IdentityRepo.findUserIdByContact). Not FOR UPDATE:
   * that would also block the FOR KEY SHARE a foreign-key check on this row takes (a step-up code insert or update),
   * which can deadlock against a transaction that holds this lock and waits on that code row.
   */
  const lockUser = async (userId: string) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("no key update");
  };

  return {
    async consumeSignupTicket(tokenSha256, now) {
      const [row] = await tx
        .update(signupTickets)
        .set({ usedAt: now })
        .where(
          and(eq(signupTickets.tokenSha256, tokenSha256), isNull(signupTickets.usedAt), gt(signupTickets.expiresAt, now)),
        )
        .returning({ kind: signupTickets.contactKind, value: signupTickets.contactValue });
      return row ?? null;
    },

    async insertUser({ id, username, displayName, now }) {
      const rows = await tx
        .insert(users)
        .values({ id, username, displayName, createdAt: now })
        .onConflictDoNothing()
        .returning({ id: users.id });
      return rows.length > 0;
    },

    async insertContact({ userId, contact }) {
      const rows = await tx
        .insert(contacts)
        .values({ kind: contact.kind, value: contact.value, userId })
        .onConflictDoNothing()
        .returning({ value: contacts.value });
      return rows.length > 0;
    },

    async insertBankAccount({ userId, bankCode, accountNumber, accountName, verified, now }) {
      await tx.insert(bankAccounts).values({
        id: newId(),
        userId,
        bankCode,
        accountNumberSealed: cipher.seal(accountNumber, ACCOUNT_NUMBER),
        accountNumberBidx: cipher.index(accountNumber),
        accountNumberLast4: cipher.last4(accountNumber),
        accountName,
        verified,
        createdAt: now,
      });
    },

    async listBankAccounts(userId) {
      const rows = await tx
        .select({
          bankCode: bankAccounts.bankCode,
          sealed: bankAccounts.accountNumberSealed,
          accountName: bankAccounts.accountName,
          verified: bankAccounts.verified,
        })
        .from(bankAccounts)
        .where(eq(bankAccounts.userId, userId))
        .orderBy(bankAccounts.createdAt, bankAccounts.id);
      return rows.map(({ sealed, ...r }) => ({ ...r, accountNumber: cipher.open(sealed, ACCOUNT_NUMBER) }));
    },

    async listBankAccountsPublic(userId) {
      return tx
        .select({ id: bankAccounts.id, bankCode: bankAccounts.bankCode, accountName: bankAccounts.accountName, last4: bankAccounts.accountNumberLast4 })
        .from(bankAccounts)
        .where(and(eq(bankAccounts.userId, userId), eq(bankAccounts.verified, true)))
        .orderBy(bankAccounts.createdAt, bankAccounts.id);
    },

    async bankAccountForQuote(userId, id) {
      const [row] = await tx
        .select({ id: bankAccounts.id, bankCode: bankAccounts.bankCode, accountName: bankAccounts.accountName, last4: bankAccounts.accountNumberLast4 })
        .from(bankAccounts)
        .where(and(eq(bankAccounts.id, id), eq(bankAccounts.userId, userId), eq(bankAccounts.verified, true)));
      return row ?? null;
    },

    async bankAccountForPayout(userId, id) {
      const [row] = await tx
        .select({
          id: bankAccounts.id,
          bankCode: bankAccounts.bankCode,
          accountName: bankAccounts.accountName,
          last4: bankAccounts.accountNumberLast4,
          sealed: bankAccounts.accountNumberSealed,
        })
        .from(bankAccounts)
        .where(and(eq(bankAccounts.id, id), eq(bankAccounts.userId, userId), eq(bankAccounts.verified, true)));
      if (!row) return null;
      const { sealed, ...rest } = row;
      return { ...rest, accountNumber: cipher.open(sealed, ACCOUNT_NUMBER) };
    },

    async ticketIsLive(tokenSha256, now) {
      const [row] = await tx
        .select({ t: signupTickets.tokenSha256 })
        .from(signupTickets)
        .where(
          and(eq(signupTickets.tokenSha256, tokenSha256), isNull(signupTickets.usedAt), gt(signupTickets.expiresAt, now)),
        );
      return row !== undefined;
    },

    async getProfile(userId) {
      const [row] = await tx
        .select({ username: users.username, displayName: users.displayName, tier: users.tier, walletStatus: users.walletStatus })
        .from(users)
        .where(eq(users.id, userId));
      return row ?? null;
    },

    async signedUpAt(userId) {
      const [row] = await tx.select({ at: users.createdAt }).from(users).where(eq(users.id, userId));
      return row?.at ?? null;
    },

    async lockCashoutProfile(userId) {
      // FOR NO KEY UPDATE, not FOR UPDATE: it still serialises two confirms for one user, but it does not block the
      // FOR KEY SHARE that Postgres takes on this row for a foreign-key check. A step-up verify updates its code row
      // twice in one transaction, and the second update re-checks the code's user_id key: under FOR UPDATE that
      // waited on this lock while the confirm holding it waited on the code row, a deadlock.
      const [row] = await tx
        .select(CASHOUT_PROFILE)
        .from(users)
        .where(eq(users.id, userId))
        .for("no key update");
      return row ?? null;
    },

    async getCashoutProfile(userId) {
      const [row] = await tx
        .select(CASHOUT_PROFILE)
        .from(users)
        .where(eq(users.id, userId));
      return row ?? null;
    },

    async getPublicProfile(username) {
      // Column by column: `bank_accounts` is asked only whether a verified row exists, never what is in it.
      const [row] = await tx
        .select({
          id: users.id,
          username: users.username,
          displayName: users.displayName,
          createdAt: users.createdAt,
          tier: users.tier,
          showMemberSince: users.showMemberSince,
          showPaymentsReceived: users.showPaymentsReceived,
          verifiedBank: sql<boolean>`exists (select 1 from bank_accounts ba where ba.user_id = "users"."id" and ba.verified)`,
        })
        .from(users)
        .where(eq(users.username, username));
      if (!row) return null;
      // Read only when shown. Credited deposits only; a credit under a cent has no receipt, and the floor is kept here too.
      let paymentsReceived: number | null = null;
      if (row.showPaymentsReceived) {
        const [c] = await tx
          .select({ n: count() })
          .from(receipts)
          .innerJoin(deposits, eq(deposits.id, receipts.depositId))
          .where(and(eq(receipts.userId, row.id), eq(deposits.status, "credited"), gte(receipts.amount, RECEIPT_FLOOR)));
        paymentsReceived = c?.n ?? 0;
      }
      return {
        username: row.username,
        displayName: row.displayName,
        createdAt: row.createdAt,
        tier: row.tier,
        verifiedBank: row.verifiedBank,
        showMemberSince: row.showMemberSince,
        showPaymentsReceived: row.showPaymentsReceived,
        paymentsReceived,
      };
    },

    async getPrivacy(userId) {
      const [row] = await tx
        .select({ showMemberSince: users.showMemberSince, showPaymentsReceived: users.showPaymentsReceived })
        .from(users)
        .where(eq(users.id, userId));
      return row ?? null;
    },

    async getNotificationPrefs(userId) {
      const [row] = await tx.select(prefColumns).from(notificationPrefs).where(eq(notificationPrefs.userId, userId));
      return row ?? null;
    },

    async setNotificationPrefs(userId, change, now) {
      const set = { ...change, updatedAt: now };
      // One statement, so two first writes at once both land.
      const [row] = await tx
        .insert(notificationPrefs)
        .values({ userId, ...set })
        .onConflictDoUpdate({ target: notificationPrefs.userId, set })
        .returning(prefColumns);
      if (!row) throw new Error("the notification switches were not saved");
      return row;
    },

    async setPrivacy(userId, change) {
      const set: Partial<Privacy> = {};
      if (change.showMemberSince !== undefined) set.showMemberSince = change.showMemberSince;
      if (change.showPaymentsReceived !== undefined) set.showPaymentsReceived = change.showPaymentsReceived;
      if (Object.keys(set).length > 0) await tx.update(users).set(set).where(eq(users.id, userId));
      const [row] = await tx
        .select({ showMemberSince: users.showMemberSince, showPaymentsReceived: users.showPaymentsReceived })
        .from(users)
        .where(eq(users.id, userId));
      return row ?? null;
    },

    async contactOf(userId) {
      const rows = await tx.select({ kind: contacts.kind, value: contacts.value }).from(contacts).where(eq(contacts.userId, userId));
      // Email first (a deterministic pick), then phone.
      const best = rows.find((c) => c.kind === "email") ?? rows.find((c) => c.kind === "phone");
      return best ? { kind: best.kind, value: best.value } : null;
    },

    async contactsOf(userId) {
      const rows = await tx.select({ kind: contacts.kind, value: contacts.value }).from(contacts).where(eq(contacts.userId, userId)).orderBy(contacts.value);
      // At most one per kind, email first: a security notice goes to each way the person can be reached.
      const out: Array<{ kind: "email" | "phone"; value: string }> = [];
      for (const kind of ["email", "phone"] as const) {
        const c = rows.find((x) => x.kind === kind);
        if (c) out.push({ kind, value: c.value });
      }
      return out;
    },

    async getWalletTarget(userId) {
      const [row] = await tx
        .select({ username: users.username, walletStatus: users.walletStatus })
        .from(users)
        .where(eq(users.id, userId));
      if (!row) return null;
      const [w] = await tx.select({ id: walletAccounts.id }).from(walletAccounts).where(eq(walletAccounts.userId, userId));
      return { ...row, hasWallet: w !== undefined };
    },

    async setWalletStatus(userId, status) {
      await tx.update(users).set({ walletStatus: status }).where(and(eq(users.id, userId), ne(users.walletStatus, "ready")));
    },

    async insertWallet({ userId, provider, providerAccountId, addresses, now }) {
      const inserted = await tx
        .insert(walletAccounts)
        .values({ id: newId(), userId, provider, providerAccountId, createdAt: now })
        .onConflictDoNothing()
        .returning({ id: walletAccounts.id });
      // Whatever the conflict was, the stored row must be this user's wallet at this provider account.
      const [stored] = await tx
        .select({ provider: walletAccounts.provider, providerAccountId: walletAccounts.providerAccountId })
        .from(walletAccounts)
        .where(eq(walletAccounts.userId, userId));
      if (!stored || stored.provider !== provider || stored.providerAccountId !== providerAccountId) {
        throw new Error(`Wallet account for user ${userId} conflicts with an existing wallet`);
      }
      if (inserted.length === 0) {
        // The account was already stored. Its addresses are the ones whose key was escrowed, so a
        // replay must bring exactly that set: appending would store an address we hold no key for.
        const have = await tx
          .select({ chain: walletAddresses.chain, address: walletAddresses.address })
          .from(walletAddresses)
          .where(and(eq(walletAddresses.userId, userId), eq(walletAddresses.providerAccountId, providerAccountId)));
        const norm = (xs: Array<{ chain: string; address: string }>) => [...new Set(xs.map((a) => `${a.chain}:${a.address}`))].sort();
        if (norm(have).join(",") !== norm(addresses).join(",")) {
          throw new Error(`Wallet ${provider}:${providerAccountId} is already stored with a different address set`);
        }
        return;
      }
      if (addresses.length > 0) {
        await tx
          .insert(walletAddresses)
          .values(addresses.map((a) => ({ chain: a.chain, address: a.address, userId, providerAccountId })))
          .onConflictDoNothing();
        // A conflicting address that is someone else's would credit the wrong user: fail loudly.
        for (const a of addresses) {
          const [owner] = await tx
            .select({ userId: walletAddresses.userId })
            .from(walletAddresses)
            .where(and(eq(walletAddresses.chain, a.chain), eq(walletAddresses.address, a.address)));
          if (!owner || owner.userId !== userId) {
            throw new Error(`Wallet address ${a.chain}:${a.address} already belongs to another user`);
          }
        }
      }
    },

    async replaceContact(userId, kind, value) {
      await lockUser(userId);
      // Take the new contact first: nothing is removed unless it is (now) this user's.
      await tx.insert(contacts).values({ kind, value, userId }).onConflictDoNothing();
      const [held] = await tx.select({ userId: contacts.userId }).from(contacts).where(and(eq(contacts.kind, kind), eq(contacts.value, value)));
      if (held?.userId !== userId) return false;
      await tx.delete(contacts).where(and(eq(contacts.userId, userId), eq(contacts.kind, kind), ne(contacts.value, value)));
      return true;
    },

    async kindsHeldByOthers(userId, list) {
      const kinds: Array<(typeof list)[number]["kind"]> = [];
      for (const c of list) {
        const [held] = await tx.select({ userId: contacts.userId }).from(contacts).where(and(eq(contacts.kind, c.kind), eq(contacts.value, c.value)));
        if (held !== undefined && held.userId !== userId) kinds.push(c.kind);
      }
      return kinds;
    },

    async restoreContacts(userId, list) {
      await lockUser(userId);
      await tx.delete(contacts).where(eq(contacts.userId, userId));
      const skipped: Array<(typeof list)[number]["kind"]> = [];
      for (const c of list) {
        await tx.insert(contacts).values({ kind: c.kind, value: c.value, userId }).onConflictDoNothing();
        const [held] = await tx.select({ userId: contacts.userId }).from(contacts).where(and(eq(contacts.kind, c.kind), eq(contacts.value, c.value)));
        if (held?.userId !== userId) skipped.push(c.kind);
      }
      return skipped;
    },

    async revokeAllSessions(userId, at) {
      const rows = await tx
        .update(sessions)
        .set({ revokedAt: at })
        .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))
        .returning({ id: sessions.id });
      return rows.length;
    },

    async setFrozen(userId, at) {
      const rows = await tx.update(users).set({ frozenAt: at }).where(eq(users.id, userId)).returning({ id: users.id });
      return rows.length === 1;
    },

    async extendMoneyOutLock(userId, until) {
      // greatest() ignores a null: an unlocked user gets `until`.
      await tx
        .update(users)
        .set({ moneyOutLockedUntil: sql`greatest(${users.moneyOutLockedUntil}, ${until.toISOString()}::timestamptz)` })
        .where(eq(users.id, userId));
    },

    async setTier(userId, tier) {
      await tx.update(users).set({ tier }).where(eq(users.id, userId));
    },

    async setRecoveryChecked(userId, at) {
      await tx.update(users).set({ recoveryCheckedAt: at }).where(eq(users.id, userId));
    },
  };
}
