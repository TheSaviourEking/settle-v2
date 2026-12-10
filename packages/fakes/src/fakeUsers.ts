import type { Db } from "@settle/persistence";

export type FakeUsers = {
  /** Test hook: sets `users.tier` by username. False when no such user. */
  setTier(username: string, tier: number): Promise<boolean>;
  /** Test hook: the user id for a username, or null. */
  idOf(username: string): Promise<string | null>;
  /** Test hook: ends the cooling-off of the user's active saved address now (`usable_from = now()`). False when none. */
  ripenWithdrawAddress(username: string, address: string): Promise<boolean>;
};

/** Writes the real `users` and `withdraw_addresses` tables through the app connection (it holds the column grants). Fake surface only. */
export function createFakeUsers(opts: { db: Db }): FakeUsers {
  const sql = opts.db.$client;
  return {
    async setTier(username, tier) {
      const rows = await sql`update users set tier = ${tier} where username = ${username} returning id`;
      return rows.length > 0;
    },
    async idOf(username) {
      const [row] = await sql<{ id: string }[]>`select id from users where username = ${username}`;
      return row?.id ?? null;
    },
    async ripenWithdrawAddress(username, address) {
      // The app role holds UPDATE on usable_from (migration 0023); addresses are stored lowercased.
      const rows = await sql`
        update withdraw_addresses set usable_from = now()
        where state = 'active' and address = ${address.trim().toLowerCase()}
          and user_id = (select id from users where username = ${username})
        returning id`;
      return rows.length > 0;
    },
  };
}
