import postgres from "postgres";
import { migrate } from "../migrate.js";
import { ADMIN_LOGIN_PASSWORD, ADMIN_URL, APP_PASSWORD, staleDatabases, startRun, TEMPLATE_LOCK_ID, testDbNames, urlFor } from "./config.js";

/**
 * A run's databases outlive it only when its process died before teardown; once the run has neither started nor
 * cloned (a live watch session clones on every re-run) for this long, they are dropped.
 */
const LEFTOVER_AGE_MS = 24 * 3600_000;

/**
 * Vitest globalSetup (named `setup` and `teardown`, no default export: vitest ignores `teardown` beside a default):
 * names this run (the test processes inherit the id), builds the package's migrated template database once, and
 * drops the run's databases at teardown.
 */
export async function setup(): Promise<void> {
  startRun();
  const { template } = testDbNames();
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
  try {
    await sweepLeftovers(admin);
    // Session-level lock: serialises template builds against clones from any package or process.
    await admin`select pg_advisory_lock(${TEMPLATE_LOCK_ID})`;
    await admin.unsafe(`drop database if exists ${template} with (force)`);
    await admin.unsafe(`create database ${template}`);
    await migrate(urlFor(template), { appPassword: APP_PASSWORD, adminPassword: ADMIN_LOGIN_PASSWORD, rotatePassword: false });
  } finally {
    await admin.end(); // releases the lock
  }
}

/** Drops this package's databases of this run: its template, every worker's clone and anything a test derived from one. */
export async function teardown(): Promise<void> {
  const { prefix } = testDbNames();
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
  try {
    const rows = await admin<{ datname: string }[]>`
      select datname from pg_database where left(datname, ${prefix.length + 1}) = ${`${prefix}_`}`;
    for (const r of rows) await admin.unsafe(`drop database if exists ${quoteIdent(r.datname)} with (force)`);
  } finally {
    await admin.end();
  }
}

/**
 * Best effort: test databases of runs not started or used for over a day (their process died before its teardown).
 * A run is aged by its last use, so a watch session that cloned within the day keeps every database it may use.
 */
async function sweepLeftovers(admin: postgres.Sql): Promise<void> {
  try {
    const rows = await admin<{ datname: string; note: string | null }[]>`
      select datname, shobj_description(oid, 'pg_database') as note from pg_database where left(datname, 12) = 'settle_test_'`;
    for (const datname of staleDatabases(rows, Date.now(), LEFTOVER_AGE_MS)) {
      await admin.unsafe(`drop database if exists ${quoteIdent(datname)} with (force)`).catch(() => {});
    }
  } catch {
    // Never fail a run over another run's leftovers.
  }
}

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;
