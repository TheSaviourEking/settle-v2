import { newId } from "@settle/contracts";
import type { AccountRepo } from "@settle/ports";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { Tx } from "../db.js";
import { bankAccounts, contacts, signupTickets, users, walletAccounts, walletAddresses } from "../schema/index.js";

/** Conflicts are reported as `false` via ON CONFLICT DO NOTHING: a unique violation would abort the transaction. */
export function createAccountRepo(tx: Tx): AccountRepo {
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
      await tx
        .insert(bankAccounts)
        .values({ id: newId(), userId, bankCode, accountNumber, accountName, verified, createdAt: now });
    },

    async getWalletTarget(userId) {
      const [row] = await tx
        .select({ username: users.username, walletStatus: users.walletStatus })
        .from(users)
        .where(eq(users.id, userId));
      return row ?? null;
    },

    async setWalletStatus(userId, status) {
      await tx.update(users).set({ walletStatus: status }).where(eq(users.id, userId));
    },

    async insertWallet({ userId, provider, providerAccountId, addresses, now }) {
      await tx
        .insert(walletAccounts)
        .values({ id: newId(), userId, provider, providerAccountId, createdAt: now })
        .onConflictDoNothing();
      // Whatever the conflict was, the stored row must be this user's wallet at this provider account.
      const [stored] = await tx
        .select({ provider: walletAccounts.provider, providerAccountId: walletAccounts.providerAccountId })
        .from(walletAccounts)
        .where(eq(walletAccounts.userId, userId));
      if (!stored || stored.provider !== provider || stored.providerAccountId !== providerAccountId) {
        throw new Error(`Wallet account for user ${userId} conflicts with an existing wallet`);
      }
      if (addresses.length > 0) {
        await tx
          .insert(walletAddresses)
          .values(addresses.map((a) => ({ chain: a.chain, address: a.address, userId, providerAccountId })))
          .onConflictDoNothing();
      }
    },
  };
}
