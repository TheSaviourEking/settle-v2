import type { Db } from "@settle/persistence";

export type FakeUsers = {
  /** Test hook: sets `users.tier` by username. False when no such user. */
  setTier(username: string, tier: number): Promise<boolean>;
};

/** Writes the real `users` table through the app connection (it holds UPDATE on tier). Fake surface only. */
export function createFakeUsers(opts: { db: Db }): FakeUsers {
  const sql = opts.db.$client;
  return {
    async setTier(username, tier) {
      const rows = await sql`update users set tier = ${tier} where username = ${username} returning id`;
      return rows.length > 0;
    },
  };
}
