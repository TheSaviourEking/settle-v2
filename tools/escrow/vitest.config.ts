import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // RSA-4096 generation, 1M-iteration PBKDF2 and database hooks share the CPU with every other package in a parallel turbo run.
    // useTestDb's clone waits on the cluster-wide template lock behind every other DB package.
    testTimeout: 120_000,
    hookTimeout: 300_000,
    include: ["src/**/*.test.ts"],
    globalSetup: ["@settle/persistence/testing/global-setup"],
  },
});
