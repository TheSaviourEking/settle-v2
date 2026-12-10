import { DB_TEST_LIMITS } from "@settle/persistence/testing/vitest-limits";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Database hooks and tests share the CPU and one Postgres cluster with every other package in a
    // parallel turbo run: bounded workers and clone headroom (packages/persistence/src/test/vitestLimits.ts).
    ...DB_TEST_LIMITS,
    include: ["src/**/*.test.ts"],
    globalSetup: ["@settle/persistence/testing/global-setup"],
    // Says "host stall: Ns" beside a failure that happened while the process was frozen (packages/persistence/src/test/stallWatchSetup.ts).
    setupFiles: ["@settle/persistence/testing/stall-watch"],
  },
});
