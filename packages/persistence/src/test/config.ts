export const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgres://settle:settle@localhost:54329/settle";
export const APP_LOGIN = "settle_app_login";
export const APP_PASSWORD = process.env.DATABASE_APP_PASSWORD ?? "settle_app";

const MAX_IDENT = 63;

/**
 * Database names scoped to one package, so packages testing in parallel under turbo never
 * share a template or worker database. `packageName` defaults to the running pnpm script's package.
 */
export function testDbNames(
  packageName = process.env.npm_package_name ?? "default",
  poolId = process.env.VITEST_POOL_ID ?? "0",
): { template: string; worker: string } {
  const pool = poolId.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  const slug = packageName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const prefix = `settle_test_${slug}`.slice(0, MAX_IDENT - "_template".length);
  return { template: `${prefix}_template`, worker: `${prefix.slice(0, MAX_IDENT - pool.length - 1)}_${pool}` };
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
