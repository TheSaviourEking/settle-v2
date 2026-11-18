import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // RSA-4096 generation and database hooks share the CPU with every other package in a parallel turbo run.
    // useTestDb's clone waits on the cluster-wide template lock behind every other DB package's builds
    // and clones, which under a full parallel turbo run has exceeded 120s.
    testTimeout: 60_000,
    hookTimeout: 300_000,
    include: ["src/**/*.test.ts"],
    globalSetup: ["@settle/persistence/testing/global-setup"],
  },
});
