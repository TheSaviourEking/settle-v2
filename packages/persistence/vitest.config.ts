import { defineConfig } from "vitest/config";
import { DB_TEST_LIMITS } from "./src/test/vitestLimits";

export default defineConfig({
  test: {
    // Database hooks and tests share the CPU and one Postgres cluster with every other package in a
    // parallel turbo run: bounded workers and clone headroom (src/test/vitestLimits.ts).
    ...DB_TEST_LIMITS,
    include: ["src/**/*.test.ts"],
    globalSetup: ["./src/test/globalSetup.ts"],
    // Says "host stall: Ns" beside a failure that happened while the process was frozen.
    setupFiles: ["./src/test/stallWatchSetup.ts"],
  },
});
