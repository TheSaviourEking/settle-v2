import { DB_TEST_LIMITS } from "@settle/persistence/testing/vitest-limits";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Database hooks share the CPU and one Postgres cluster with every other package in a parallel turbo
    // run: bounded workers and clone headroom (packages/persistence/src/test/vitestLimits.ts).
    ...DB_TEST_LIMITS,
    // RSA-4096 generation and 1M-iteration PBKDF2 need more than the shared test timeout under load.
    testTimeout: 120_000,
    include: ["src/**/*.test.ts"],
    globalSetup: ["@settle/persistence/testing/global-setup"],
    // Says "host stall: Ns" beside a failure that happened while the process was frozen (packages/persistence/src/test/stallWatchSetup.ts).
    setupFiles: ["@settle/persistence/testing/stall-watch"],
  },
});
