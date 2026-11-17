import { defineConfig } from "vitest/config";

// fixtures/ holds dependency-cruiser inputs (some named *.test.ts); they are not tests.
export default defineConfig({
  test: { include: ["*.test.ts"] },
});
