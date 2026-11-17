import { readdir, readFile } from "node:fs/promises";
import postgres from "postgres";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const LOCK_ID = 7_401_031; // arbitrary, constant advisory lock key for migrations
export const APP_LOGIN_ROLE = "settle_app_login";

/**
 * Applies pending migrations/*.sql in name order, each in its own transaction, then
 * (idempotently) hardens the database and ensures the app login role. Connects as the owner.
 */
export async function migrate(url: string, opts: { appPassword: string }): Promise<string[]> {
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
    await harden(sql, opts.appPassword);
    await sql`select pg_advisory_unlock(${LOCK_ID})`;
  } finally {
    await sql.end();
  }
  return applied;
}

/**
 * Database ACLs are not copied by CREATE DATABASE ... TEMPLATE, so this runs on every migrate.
 * No temp tables for the app: they could shadow ledger tables in unqualified lookups.
 * The login role is cluster-wide and only created here (password set at creation; rotate
 * with ALTER ROLE). It holds nothing itself: everything comes from membership in settle_app.
 */
async function harden(sql: postgres.Sql, appPassword: string): Promise<void> {
  const [db] = await sql<{ stmt: string }[]>`
    select format('revoke temporary on database %I from public, settle_app', current_database()) as stmt`;
  if (db) await sql.unsafe(db.stmt);
  const [exists] = await sql`select 1 from pg_roles where rolname = ${APP_LOGIN_ROLE}`;
  if (exists) return;
  const [role] = await sql<{ stmt: string }[]>`
    select format('create role %I login inherit nosuperuser nocreatedb nocreaterole noreplication
                   in role settle_app password %L', ${APP_LOGIN_ROLE}::text, ${appPassword}::text) as stmt`;
  try {
    if (role) await sql.unsafe(role.stmt);
  } catch (e) {
    // Another database's migrator created it concurrently (roles are cluster-wide).
    if (!(e instanceof postgres.PostgresError && (e.code === "42710" || e.code === "23505"))) throw e;
  }
}
