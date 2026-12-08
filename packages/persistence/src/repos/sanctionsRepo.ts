import type { SanctionsRepo } from "@settle/ports";
import { eq, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { sanctionedAddresses, sanctionsListState } from "../schema/index.js";

/** The refresh's advisory lock: next to the migration lock (7_401_031) and the test template lock (7_401_032). */
export const SANCTIONS_REFRESH_LOCK_ID = 7_401_033;

/** Rows per INSERT: well under Postgres's 65,535 bind parameters (three per row). */
const INSERT_BATCH = 1_000;

/** Every time is the database's (R7): nothing here takes a `Date`, and the list's age is measured in SQL. */
export function createSanctionsRepo(tx: Tx): SanctionsRepo {
  const s = sanctionsListState;
  return {
    async state() {
      const [row] = await tx
        .select({
          lastModified: s.lastModified,
          digest: s.digest,
          publishDate: s.publishDate,
          addressCount: s.addressCount,
          evmCount: s.evmCount,
          loadedAt: s.loadedAt,
          checkedAt: s.checkedAt,
          ageMs: sql<number>`(extract(epoch from (now() - ${s.checkedAt})) * 1000)::float8`.mapWith(Number),
        })
        .from(s)
        .where(eq(s.id, 1));
      if (!row) return null;
      return {
        version: { lastModified: row.lastModified, digest: row.digest, publishDate: row.publishDate },
        addressCount: row.addressCount,
        evmCount: row.evmCount,
        loadedAt: row.loadedAt,
        checkedAt: row.checkedAt,
        ageMs: row.ageMs,
      };
    },

    async isListed(address) {
      const [row] = await tx
        .select({ one: sql<number>`1` })
        .from(sanctionedAddresses)
        .where(eq(sanctionedAddresses.address, address))
        .limit(1);
      return row !== undefined;
    },

    async lockForRefresh() {
      await tx.execute(sql`select pg_advisory_xact_lock(${SANCTIONS_REFRESH_LOCK_ID}::bigint)`);
    },

    async replaceList(rows, version, counts) {
      if (counts.address !== rows.length) throw new Error(`sanctions replaceList: ${rows.length} rows but an address count of ${counts.address}`);
      await tx.delete(sanctionedAddresses);
      for (let i = 0; i < rows.length; i += INSERT_BATCH) {
        await tx.insert(sanctionedAddresses).values(rows.slice(i, i + INSERT_BATCH));
      }
      const fields = {
        lastModified: version.lastModified,
        digest: version.digest,
        publishDate: version.publishDate,
        addressCount: counts.address,
        evmCount: counts.evm,
        loadedAt: sql`now()`,
        checkedAt: sql`now()`,
      };
      await tx.insert(s).values({ id: 1, ...fields }).onConflictDoUpdate({ target: s.id, set: fields });
    },

    async markChecked() {
      // greatest(): a database clock that stepped back since the load can never break checked_at >= loaded_at.
      await tx.update(s).set({ checkedAt: sql`greatest(now(), ${s.loadedAt})` }).where(eq(s.id, 1));
    },
  };
}
