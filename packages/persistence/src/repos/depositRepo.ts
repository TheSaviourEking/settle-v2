import { usd } from "@settle/contracts";
import { normalizeTxHash } from "@settle/domain";
import type { ActivityItem, DepositRepo } from "@settle/ports";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { chainCursors, deposits, paymentLinks, payerIntents, receipts, transfers, users, walletAccounts, walletAddresses } from "../schema/index.js";

/** Conflicts are reported as `false` via ON CONFLICT DO NOTHING: a unique violation would abort the transaction. */
export function createDepositRepo(tx: Tx): DepositRepo {
  return {
    async ownersOf(chain, addresses) {
      if (addresses.length === 0) return [];
      // The wallet account must be the one that owns the address, or the holder account would be wrong.
      return tx
        .select({
          address: walletAddresses.address,
          userId: walletAddresses.userId,
          provider: walletAccounts.provider,
          providerAccountId: walletAccounts.providerAccountId,
        })
        .from(walletAddresses)
        .innerJoin(
          walletAccounts,
          and(
            eq(walletAccounts.userId, walletAddresses.userId),
            eq(walletAccounts.providerAccountId, walletAddresses.providerAccountId),
          ),
        )
        .where(and(eq(walletAddresses.chain, chain), inArray(walletAddresses.address, [...new Set(addresses)])));
    },

    async addressesOn(chain) {
      const rows = await tx
        .select({ address: walletAddresses.address })
        .from(walletAddresses)
        .where(eq(walletAddresses.chain, chain))
        .orderBy(walletAddresses.address);
      return rows.map((r) => r.address);
    },

    async insertDeposit(d) {
      const rows = await tx
        .insert(deposits)
        .values(d)
        .onConflictDoNothing({ target: [deposits.chain, deposits.txHash, deposits.logIndex] })
        .returning({ id: deposits.id });
      if (rows.length > 0) return { created: true, status: d.status };
      // READ COMMITTED: ON CONFLICT waited for the competing insert to commit; this statement sees it.
      const [stored] = await tx
        .select({ status: deposits.status })
        .from(deposits)
        .where(and(eq(deposits.chain, d.chain), eq(deposits.txHash, d.txHash), eq(deposits.logIndex, d.logIndex)));
      if (!stored) throw new Error(`Deposit ${d.chain}:${d.txHash}:${d.logIndex} conflicted but is not visible`);
      return { created: false, status: stored.status };
    },

    async receivedCredit(chain, txHash, logIndex) {
      const [row] = await tx
        .select({ id: deposits.id, userId: deposits.userId, amount: deposits.amount, createdAt: deposits.createdAt })
        .from(deposits)
        .where(
          and(
            eq(deposits.chain, chain),
            eq(deposits.txHash, txHash),
            eq(deposits.logIndex, logIndex),
            eq(deposits.status, "credited"),
            eq(deposits.fromSettle, false),
            isNull(deposits.transferId),
            isNull(deposits.payoutId),
          ),
        );
      return row && row.amount !== null ? { id: row.id, userId: row.userId, amount: usd(row.amount), createdAt: row.createdAt } : null;
    },

    async openIntents(userId, amount) {
      const rows = await tx
        .select({
          id: payerIntents.id,
          linkId: payerIntents.linkId,
          payerName: payerIntents.payerName,
          amount: payerIntents.amount,
          createdAt: payerIntents.createdAt,
          expiresAt: payerIntents.expiresAt,
        })
        .from(payerIntents)
        .leftJoin(paymentLinks, eq(paymentLinks.id, payerIntents.linkId))
        .where(
          and(
            eq(payerIntents.userId, userId),
            eq(payerIntents.amount, amount),
            eq(payerIntents.status, "open"),
            // An intent on a closed or paid link no longer matches; one without a link always may.
            or(isNull(payerIntents.linkId), eq(paymentLinks.status, "open")),
          ),
        )
        .orderBy(payerIntents.createdAt, payerIntents.id);
      return rows.map((r) => ({ ...r, amount: usd(r.amount) }));
    },

    async linkPayout(depositId, payoutId) {
      const rows = await tx
        .update(deposits)
        .set({ payoutId })
        .where(and(eq(deposits.id, depositId), isNull(deposits.payoutId)))
        .returning({ id: deposits.id });
      return rows.length === 1;
    },

    async linkTransfer(depositId, transferId) {
      const rows = await tx
        .update(deposits)
        .set({ transferId })
        .where(and(eq(deposits.id, depositId), isNull(deposits.transferId)))
        .returning({ id: deposits.id });
      return rows.length === 1;
    },

    async depositByTx(chain, txHash, toAddress) {
      const [row] = await tx
        .select({ id: deposits.id, userId: deposits.userId, amount: deposits.amount, status: deposits.status, transferId: deposits.transferId })
        .from(deposits)
        .where(and(eq(deposits.chain, chain), eq(deposits.txHash, txHash), eq(deposits.toAddress, toAddress)))
        .orderBy(asc(deposits.logIndex))
        .limit(1);
      return row ? { ...row, amount: row.amount === null ? null : usd(row.amount) } : null;
    },

    async fillPayerName(depositId, name) {
      const rows = await tx
        .update(receipts)
        .set({ payerName: name })
        .where(and(eq(receipts.depositId, depositId), isNull(receipts.payerName)))
        .returning({ id: receipts.id });
      return rows.length === 1;
    },

    async lockTx(chain, txHash) {
      // Transaction-scoped: released at commit or rollback. Keyed by chain and the normalised hash, so any
      // casing of one hash takes the same lock.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`tx:${chain}:${normalizeTxHash(chain, txHash)}`}, 0))`);
    },

    async receiptOf(depositId) {
      const [row] = await tx.select({ serial: receipts.serial, payerName: receipts.payerName }).from(receipts).where(eq(receipts.depositId, depositId));
      return row ?? null;
    },

    async receiptDetails(depositId) {
      const [row] = await tx
        .select({ serial: receipts.serial, note: paymentLinks.note, senderUsername: users.username, sendNote: transfers.note, createdAt: receipts.createdAt })
        .from(receipts)
        .leftJoin(paymentLinks, eq(paymentLinks.id, receipts.linkId))
        .leftJoin(transfers, eq(transfers.id, receipts.transferId))
        .leftJoin(users, eq(users.id, transfers.userId))
        .where(eq(receipts.depositId, depositId));
      return row ?? null;
    },

    async receiptOfTransfer(transferId) {
      const [row] = await tx.select({ serial: receipts.serial }).from(receipts).where(eq(receipts.transferId, transferId));
      return row?.serial ?? null;
    },

    async listUnlinkedSettleDeposits(limit) {
      const rows = await tx
        .select({
          id: deposits.id,
          chain: deposits.chain,
          txHash: deposits.txHash,
          userId: deposits.userId,
          toAddress: deposits.toAddress,
          amount: deposits.amount,
          createdAt: deposits.createdAt,
        })
        .from(deposits)
        .where(
          and(
            eq(deposits.fromSettle, true),
            isNull(deposits.transferId),
            isNull(deposits.reviewFlaggedAt),
            eq(deposits.status, "credited"),
            sql`not exists (select 1 from ${receipts} rc where rc.deposit_id = ${deposits.id})`,
          ),
        )
        .orderBy(asc(deposits.createdAt), asc(deposits.id))
        .limit(limit);
      return rows.flatMap((r) => (r.amount === null ? [] : [{ ...r, amount: usd(r.amount) }]));
    },

    async markDepositReviewFlagged(depositId, now) {
      const rows = await tx
        .update(deposits)
        .set({ reviewFlaggedAt: now })
        .where(and(eq(deposits.id, depositId), isNull(deposits.reviewFlaggedAt)))
        .returning({ id: deposits.id });
      return rows.length === 1;
    },

    async findUnlinkedRefund(userId, after, minAmount) {
      const [row] = await tx
        .select({ id: deposits.id, amount: deposits.amount })
        .from(deposits)
        .where(
          and(
            eq(deposits.userId, userId),
            isNull(deposits.payoutId),
            // A send's credit is a payment from a person, never a cash-out coming back.
            isNull(deposits.transferId),
            // Paid from a Settle wallet: a send whose link may not have landed yet, never a refund.
            eq(deposits.fromSettle, false),
            eq(deposits.chain, "base"),
            eq(deposits.asset, "USDC"),
            eq(deposits.status, "credited"),
            sql`${deposits.createdAt} > ${after.toISOString()}::timestamptz`,
            sql`${deposits.amount} >= ${minAmount.toString()}::numeric`,
            sql`not exists (select 1 from ${receipts} rc where rc.deposit_id = ${deposits.id} and rc.intent_id is not null)`,
          ),
        )
        .orderBy(asc(deposits.createdAt), asc(deposits.id))
        .limit(1);
      return row && row.amount !== null ? { id: row.id, amount: usd(row.amount) } : null;
    },

    async payoutOf(depositId) {
      const [row] = await tx.select({ payoutId: deposits.payoutId }).from(deposits).where(eq(deposits.id, depositId)).limit(1);
      return row?.payoutId ?? null;
    },

    async claimIntent(intentId) {
      // READ COMMITTED: a concurrent claimer's row lock is waited for, then the status re-checked.
      const rows = await tx
        .update(payerIntents)
        .set({ status: "matched" })
        .where(and(eq(payerIntents.id, intentId), eq(payerIntents.status, "open")))
        .returning({ id: payerIntents.id });
      return rows.length > 0;
    },

    async markFixedLinkPaid(linkId) {
      await tx
        .update(paymentLinks)
        .set({ status: "paid" })
        .where(and(eq(paymentLinks.id, linkId), eq(paymentLinks.status, "open"), sql`${paymentLinks.amount} is not null`));
    },

    async insertReceipt(r) {
      const rows = await tx
        .insert(receipts)
        .values(r)
        .onConflictDoNothing({ target: receipts.serial })
        .returning({ id: receipts.id });
      return rows.length > 0;
    },

    async findReceipt(serial) {
      const [row] = await tx
        .select({
          serial: receipts.serial,
          amount: receipts.amount,
          payerName: receipts.payerName,
          username: users.username,
          displayName: users.displayName,
          createdAt: receipts.createdAt,
        })
        .from(receipts)
        .innerJoin(users, eq(users.id, receipts.userId))
        .where(eq(receipts.serial, serial));
      if (!row) return null;
      return {
        serial: row.serial,
        amount: usd(row.amount),
        payerName: row.payerName,
        recipient: { username: row.username, displayName: row.displayName },
        createdAt: row.createdAt,
      };
    },

    async listReceipts(userId, { after, limit }) {
      const rows = await tx
        .select({
          serial: receipts.serial,
          amount: receipts.amount,
          payerName: receipts.payerName,
          createdAt: receipts.createdAt,
          fromUsername: users.username,
          fromDisplayName: users.displayName,
        })
        .from(receipts)
        // The sender of the send this receipt is for, if any (no join row for an ordinary payment).
        .leftJoin(transfers, eq(transfers.id, receipts.transferId))
        .leftJoin(users, eq(users.id, transfers.userId))
        .where(
          and(
            eq(receipts.userId, userId),
            // Row-value comparison: ties on created_at are broken by the unique serial, so no row is skipped or repeated.
            after ? sql`(${receipts.createdAt}, ${receipts.serial}) > (${after.at.toISOString()}::timestamptz, ${after.serial}::text)` : undefined,
          ),
        )
        // Forward from a cursor: ascending. Otherwise newest first.
        .orderBy(...(after ? [asc(receipts.createdAt), asc(receipts.serial)] : [desc(receipts.createdAt), desc(receipts.serial)]))
        .limit(limit);
      return rows.map(
        (r): ActivityItem => ({
          serial: r.serial,
          amount: usd(r.amount),
          payerName: r.payerName,
          from: r.fromUsername !== null && r.fromDisplayName !== null ? { username: r.fromUsername, displayName: r.fromDisplayName } : null,
          createdAt: r.createdAt,
        }),
      );
    },

    async cursor(chain) {
      const [row] = await tx.select({ block: chainCursors.block }).from(chainCursors).where(eq(chainCursors.chain, chain));
      return row?.block ?? null;
    },

    async advanceCursor(chain, block) {
      await tx
        .insert(chainCursors)
        .values({ chain, block, updatedAt: sql`now()` })
        .onConflictDoUpdate({
          target: chainCursors.chain,
          set: { block: sql`greatest(${chainCursors.block}, excluded.block)`, updatedAt: sql`now()` },
        });
    },
  };
}
