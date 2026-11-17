import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Database hooks and tests share the CPU with every other package in a parallel turbo run.
    testTimeout: 30_000,
    hookTimeout: 120_000,
    include: ["src/**/*.test.ts"],
    globalSetup: ["@settle/persistence/testing/global-setup"],
  },
});
