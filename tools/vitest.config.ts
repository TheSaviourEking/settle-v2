import { defineConfig } from "vitest/config";

// fixtures/ holds dependency-cruiser inputs (some named *.test.ts); they are not tests.
// Each test spawns the depcruise CLI (~2s idle); CPU-starved in a parallel turbo run it
// exceeded the default 5s limit.
export default defineConfig({
  test: { include: ["*.test.ts"], testTimeout: 60_000 },
});
