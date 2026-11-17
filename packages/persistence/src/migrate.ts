import { readdir, readFile } from "node:fs/promises";
import postgres from "postgres";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const LOCK_ID = 7_401_031; // arbitrary, constant advisory lock key for migrations

/** Applies pending migrations/*.sql in name order, each in its own transaction. Connects as the owner. */
export async function migrate(url: string): Promise<string[]> {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  const applied: string[] = [];
  try {
    await sql`select pg_advisory_lock(${LOCK_ID})`;
    await sql`create table if not exists schema_migrations (
      name text primary key, applied_at timestamptz not null default now())`;
    const done = new Set((await sql<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    for (const name of files) {
      if (done.has(name)) continue;
      const text = await readFile(new URL(name, MIGRATIONS_DIR), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(text);
        await tx`insert into schema_migrations (name) values (${name})`;
      });
      applied.push(name);
    }
    await sql`select pg_advisory_unlock(${LOCK_ID})`;
  } finally {
    await sql.end();
  }
  return applied;
}
