import type { WithdrawAddressRecord, WithdrawAddressRepo } from "@settle/ports";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { walletAddresses, withdrawAddresses } from "../schema/index.js";

type Row = typeof withdrawAddresses.$inferSelect;

const toRecord = (r: Row): WithdrawAddressRecord => ({
  id: r.id,
  userId: r.userId,
  chain: r.chain,
  address: r.address,
  label: r.label,
  state: r.state,
  usableFrom: r.usableFrom,
  screenedAt: r.screenedAt,
  createdAt: r.createdAt,
  activatedAt: r.activatedAt,
  removedAt: r.removedAt,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createWithdrawAddressRepo(tx: Tx): WithdrawAddressRepo {
  const owned = (userId: string, id: string) => and(eq(withdrawAddresses.id, id), eq(withdrawAddresses.userId, userId));

  return {
    async insertPending(a) {
      // Only the one-live-row-per-address race is absorbed; any other conflict still throws.
      const rows = await tx
        .insert(withdrawAddresses)
        .values({ ...a, state: "pending" })
        .onConflictDoNothing({ target: [withdrawAddresses.userId, withdrawAddresses.chain, withdrawAddresses.address], where: sql`state <> 'removed'` })
        .returning({ id: withdrawAddresses.id });
      return rows.length === 1;
    },

    async get(userId, id) {
      if (!UUID.test(id)) return null;
      const [row] = await tx.select().from(withdrawAddresses).where(owned(userId, id));
      return row ? toRecord(row) : null;
    },

    async getForUse(userId, id) {
      if (!UUID.test(id)) return null;
      const [row] = await tx.select().from(withdrawAddresses).where(owned(userId, id)).for("share");
      return row ? toRecord(row) : null;
    },

    async findLive(userId, chain, address) {
      const [row] = await tx
        .select()
        .from(withdrawAddresses)
        .where(and(eq(withdrawAddresses.userId, userId), eq(withdrawAddresses.chain, chain), eq(withdrawAddresses.address, address), ne(withdrawAddresses.state, "removed")));
      return row ? toRecord(row) : null;
    },

    async activate(userId, id, at, usableFrom) {
      const rows = await tx
        .update(withdrawAddresses)
        .set({ state: "active", usableFrom, activatedAt: at })
        .where(and(owned(userId, id), eq(withdrawAddresses.state, "pending")))
        .returning({ id: withdrawAddresses.id });
      return rows.length === 1;
    },

    async remove(userId, id, at) {
      if (!UUID.test(id)) return false;
      const rows = await tx
        .update(withdrawAddresses)
        .set({ state: "removed", removedAt: at })
        .where(and(owned(userId, id), inArray(withdrawAddresses.state, ["pending", "active"])))
        .returning({ id: withdrawAddresses.id });
      return rows.length === 1;
    },

    async listActive(userId) {
      const rows = await tx
        .select()
        .from(withdrawAddresses)
        .where(and(eq(withdrawAddresses.userId, userId), eq(withdrawAddresses.state, "active")))
        .orderBy(asc(withdrawAddresses.createdAt), asc(withdrawAddresses.id));
      return rows.map(toRecord);
    },

    async isSettleAddress(address) {
      const [row] = await tx
        .select({ one: sql<number>`1` })
        .from(walletAddresses)
        .where(sql`lower(${walletAddresses.address}) = lower(${address})`)
        .limit(1);
      return row !== undefined;
    },
  };
}
