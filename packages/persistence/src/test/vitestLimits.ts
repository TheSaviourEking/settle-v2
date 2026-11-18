/**
 * Vitest options shared by every package that tests against Postgres (`useTestDb`). A full parallel
 * turbo run starts seven such packages at once on one cluster; unbounded, each spawns a worker per
 * core and every worker clones a database under the cluster-wide template lock, so hooks time out.
 * Two workers per package bound the load, and five minutes covers a clone that waits behind every
 * other package's template build. No imports: vitest configs load this before any test runs.
 */
export const DB_TEST_LIMITS = {
  maxWorkers: 2,
  minWorkers: 1,
  testTimeout: 60_000,
  hookTimeout: 300_000,
} as const;
