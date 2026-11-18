import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import postgres from "postgres";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const LOCK_ID = 7_401_031; // arbitrary, constant advisory lock key for migrations
export const APP_LOGIN_ROLE = "settle_app_login";

/**
 * Applies pending migrations/*.sql in name order, each in its own transaction, then
 * (idempotently) hardens the database and ensures the app login role. Connects as the owner.
 */
export async function migrate(
  url: string,
  opts: {
    appPassword: string;
    loginRole?: string;
    /**
     * Default true: every run sets the login role's password. The role is cluster-wide, so test
     * databases that migrate in parallel pass false (concurrent ALTER ROLE can fail with
     * "tuple concurrently updated"); the role still gets its password when first created.
     */
    rotatePassword?: boolean;
  },
): Promise<string[]> {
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
    await harden(sql, opts.appPassword, opts.loginRole ?? APP_LOGIN_ROLE, opts.rotatePassword ?? true);
    await sql`select pg_advisory_unlock(${LOCK_ID})`;
  } finally {
    await sql.end();
  }
  return applied;
}

/** A scrubbed failure: never carries the statement or the password. */
export class LoginPasswordError extends Error {
  constructor(role: string, cause?: unknown) {
    const code = cause instanceof postgres.PostgresError ? ` (SQLSTATE ${cause.code})` : "";
    super(`could not set the password of login role ${role}${code}`);
    this.name = "LoginPasswordError";
  }
}

/**
 * The SCRAM-SHA-256 verifier Postgres would derive from the password, computed here so the
 * plaintext never reaches the server, its logs or a thrown query text. Printable ASCII only:
 * Postgres applies SASLprep to plaintext, which this does not.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  if (!/^[\x20-\x7e]+$/.test(password)) throw new Error("the login password must be printable ASCII");
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const hmac = (key: Buffer, data: string) => createHmac("sha256", key).update(data).digest();
  const stored = createHash("sha256").update(hmac(salted, "Client Key")).digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored.toString("base64")}:${hmac(salted, "Server Key").toString("base64")}`;
}

const ident = (v: string): string => `"${v.replace(/"/g, '""')}"`;
const literal = (v: string): string => `'${v.replace(/'/g, "''")}'`;

/** Sets the login role's password (as a verifier). Any failure is rethrown scrubbed. */
export async function setLoginPassword(sql: { unsafe(query: string): PromiseLike<unknown> }, role: string, password: string): Promise<void> {
  const verifier = scramVerifier(password);
  try {
    await sql.unsafe(`alter role ${ident(role)} password ${literal(verifier)}`);
  } catch (e) {
    throw new LoginPasswordError(role, e);
  }
}

/**
 * Database ACLs are not copied by CREATE DATABASE ... TEMPLATE, so this runs on every migrate.
 * No temp tables for the app: they could shadow ledger tables in unqualified lookups.
 * The login role is cluster-wide and created here. Its password is set on every run (unless
 * `rotatePassword` is false), so rotating DATABASE_APP_PASSWORD and redeploying rotates the
 * role. It holds nothing itself: everything comes from membership in settle_app.
 */
async function harden(sql: postgres.Sql, appPassword: string, loginRole: string, rotatePassword: boolean): Promise<void> {
  const [db] = await sql<{ stmt: string }[]>`
    select format('revoke temporary on database %I from public, settle_app', current_database()) as stmt`;
  if (db) await sql.unsafe(db.stmt);
  const [exists] = await sql`select 1 from pg_roles where rolname = ${loginRole}`;
  if (exists) {
    if (rotatePassword) await setLoginPassword(sql, loginRole, appPassword);
    return;
  }
  try {
    await sql.unsafe(`create role ${ident(loginRole)} login inherit nosuperuser nocreatedb nocreaterole noreplication in role settle_app`);
  } catch (e) {
    // Another database's migrator created it concurrently (roles are cluster-wide): it sets the password.
    if (!(e instanceof postgres.PostgresError && (e.code === "42710" || e.code === "23505"))) throw e;
    if (rotatePassword) await setLoginPassword(sql, loginRole, appPassword);
    return;
  }
  // Created without a password, then set through the scrubbed path.
  await setLoginPassword(sql, loginRole, appPassword);
}
