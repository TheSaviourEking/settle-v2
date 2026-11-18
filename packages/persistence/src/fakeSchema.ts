import { readFile } from "node:fs/promises";
import postgres from "postgres";

// Same key as the template lock is harmless: advisory locks are scoped to their database.
const FAKE_LOCK_ID = 7_401_032;

/**
 * Creates schema `fake` (idempotent) and grants settle_app access: the shared state of the
 * Postgres-backed fakes. Dev, test and fake-provider staging only; never a production migration.
 * Applied by `migrate --with-fakes` with the owner connection, never by the api or worker.
 */
export async function migrateFakes(ownerUrl: string): Promise<void> {
  const text = await readFile(new URL("../fake-sql/fake.sql", import.meta.url), "utf8");
  const sql = postgres(ownerUrl, { max: 1, onnotice: () => {} });
  try {
    await sql`select pg_advisory_lock(${FAKE_LOCK_ID})`;
    await sql.unsafe(text);
    await sql`select pg_advisory_unlock(${FAKE_LOCK_ID})`;
  } finally {
    await sql.end();
  }
}
