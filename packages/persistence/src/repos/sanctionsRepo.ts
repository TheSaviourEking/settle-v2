import type { SanctionsRepo } from "@settle/ports";
import { eq, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { sanctionedAddresses, sanctionsListState } from "../schema/index.js";

/** The refresh's advisory lock: next to the migration lock (7_401_031) and the test template lock (7_401_032). */
export const SANCTIONS_REFRESH_LOCK_ID = 7_401_033;

/** Postgres's lock_not_available: a `lock_timeout` ran out. */
const LOCK_NOT_AVAILABLE = "55P03";

/** The Postgres error code, on the error or on the driver error it wraps. */
function pgCode(e: unknown): string | undefined {
  const own = (e as { code?: unknown } | null)?.code;
  if (typeof own === "string") return own;
  const cause = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof cause === "string" ? cause : undefined;
}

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
          loadedAgeMs: sql<number>`(extract(epoch from (now() - ${s.loadedAt})) * 1000)::float8`.mapWith(Number),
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
        loadedAgeMs: row.loadedAgeMs,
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

    async lockForRefresh(waitMs) {
      if (!Number.isInteger(waitMs) || waitMs < 1) throw new Error(`sanctions lockForRefresh: waitMs must be a positive whole number, got ${waitMs}`);
      // SET LOCAL takes no bind parameter; waitMs is checked to be a whole number above.
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${waitMs}ms'`));
      let held: boolean;
      try {
        // In a savepoint, so a lock wait that runs out leaves the caller's transaction usable.
        await tx.transaction(async (sp) => {
          await sp.execute(sql`select pg_advisory_xact_lock(${SANCTIONS_REFRESH_LOCK_ID}::bigint)`);
        });
        held = true;
      } catch (e) {
        if (pgCode(e) !== LOCK_NOT_AVAILABLE) throw e;
        held = false;
      }
      // The bound is for the lock wait only: the rest of the transaction (replaceList) keeps the session's own.
      await tx.execute(sql`SET LOCAL lock_timeout = DEFAULT`);
      return held;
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
