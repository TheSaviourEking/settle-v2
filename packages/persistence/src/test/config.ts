import { randomBytes } from "node:crypto";

export const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgres://settle:settle@localhost:54329/settle";
export const APP_LOGIN = "settle_app_login";
export const APP_PASSWORD = process.env.DATABASE_APP_PASSWORD ?? "settle_app";
/** The admin service's login (D12). `ADMIN_URL` above is the superuser URL, not this role's. */
export const ADMIN_LOGIN = "settle_admin_login";
export const ADMIN_LOGIN_PASSWORD = process.env.DATABASE_ADMIN_PASSWORD ?? "settle_admin";

const MAX_IDENT = 63;

/**
 * Names this test run's databases. globalSetup sets it once per vitest run (see `startRun`); every test process of
 * the run inherits it, so the template globalSetup builds and the clones the test files make agree on their names.
 */
export const RUN_ID_ENV = "SETTLE_TEST_RUN_ID";

/** A run id: `r`, the run's start in seconds (base 36, 7 characters), then 3 random characters. */
const RUN_ID = /^r[0-9a-z]{10}$/;
/**
 * A run id inside a database name (`settle_test_<slug>_<run id>_<template|pool>`, optionally `_<derived>`), the id
 * and its start time captured. Anchored, and the greedy slug makes the run id the last `_r…` segment before the
 * suffix: a slug word that looks like a run id never dates the database (flake review M3).
 */
const RUN_IN_NAME = /^settle_test_[a-z0-9_]*_(r([0-9a-z]{7})[0-9a-z]{3})_[0-9a-z]+(?:_[0-9a-z]*)?$/;

/** A fresh run id, dated `now` so a leftover database can be aged from its name alone. */
export function newRunId(now = Date.now()): string {
  const secs = Math.floor(now / 1000).toString(36).padStart(7, "0");
  const rnd = [...randomBytes(3)].map((b) => (b % 36).toString(36)).join("");
  return `r${secs}${rnd}`;
}

/**
 * Starts a run: a new id in the environment, which the run's test processes inherit. Never one inherited from the
 * caller's environment, which a concurrent run of the same package could share.
 */
export function startRun(): string {
  const id = newRunId();
  process.env[RUN_ID_ENV] = id;
  return id;
}

/** The run that created `database` and when it started, or null for a name without a run id. */
export function runOf(database: string): { id: string; startedAt: Date } | null {
  const m = RUN_IN_NAME.exec(database);
  return m?.[1] && m[2] ? { id: m[1], startedAt: new Date(parseInt(m[2], 36) * 1000) } : null;
}

/** When the run that created `database` started, or null for a name without a run id. */
export function runStartedAt(database: string): Date | null {
  return runOf(database)?.startedAt ?? null;
}

/**
 * The comment a test process puts on its run's template and clone each time it clones (`useTestDb`): when the run
 * last used its databases. A watch session lives as long as its process, so its run id can be days old while it
 * still clones; the sweep ages a run by this, not by its start alone.
 */
export const USED_COMMENT_PREFIX = "settle-test used ";
export const usedComment = (at: number): string => `${USED_COMMENT_PREFIX}${at}`;

/**
 * The runs whose databases may be dropped: every database of a run, once neither its start nor any of its databases'
 * last use (the comment) is within `maxAgeMs` of `now`. Names without a run id are never listed.
 */
export function staleDatabases(rows: ReadonlyArray<{ datname: string; note: string | null }>, now: number, maxAgeMs: number): string[] {
  const lastUsed = new Map<string, number>();
  const byRun = new Map<string, string[]>();
  for (const { datname, note } of rows) {
    const run = runOf(datname);
    if (!run) continue;
    const used = note?.startsWith(USED_COMMENT_PREFIX) ? Number(note.slice(USED_COMMENT_PREFIX.length)) : NaN;
    const at = Math.max(run.startedAt.getTime(), Number.isFinite(used) ? used : 0, lastUsed.get(run.id) ?? 0);
    lastUsed.set(run.id, at);
    byRun.set(run.id, [...(byRun.get(run.id) ?? []), datname]);
  }
  const cutoff = now - maxAgeMs;
  return [...byRun].filter(([id]) => (lastUsed.get(id) ?? now) < cutoff).flatMap(([, names]) => names);
}

/**
 * Database names scoped to one package and one run, so packages testing in parallel under turbo never share a
 * template or worker database, and neither do two runs of one package (a filtered run during a full one would
 * otherwise drop the other's databases WITH (FORCE) mid-test). Every database of the package's run is named
 * `${prefix}_...`. `packageName` defaults to the running pnpm script's package, and `runId` to the one globalSetup put
 * in the environment.
 */
export function testDbNames(
  packageName = process.env.npm_package_name ?? "default",
  poolId = process.env.VITEST_POOL_ID ?? "0",
  runId = process.env[RUN_ID_ENV],
): { prefix: string; template: string; worker: string } {
  if (runId === undefined || !RUN_ID.test(runId)) {
    throw new Error(`${RUN_ID_ENV} is not a run id: run the tests through vitest with the persistence globalSetup`);
  }
  const pool = poolId.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  const slug = packageName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  // Room for the longest suffix, `_template`, so every name of the run shares the prefix.
  const prefix = `${`settle_test_${slug}`.slice(0, MAX_IDENT - runId.length - 1 - "_template".length)}_${runId}`;
  return { prefix, template: `${prefix}_template`, worker: `${prefix}_${pool}`.slice(0, MAX_IDENT) };
}

/** `ADMIN_URL` pointed at another database, optionally as another user. */
export function urlFor(database: string, user?: { name: string; password: string }): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${database}`;
  if (user) {
    u.username = user.name;
    u.password = user.password;
  }
  return u.toString();
}

/** Cluster-wide advisory lock key serialising template builds and clones across packages and processes. */
export const TEMPLATE_LOCK_ID = 7_401_032;
