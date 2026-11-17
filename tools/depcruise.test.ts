import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

function cruiseFixtures() {
  return spawnSync(
    resolve(root, "node_modules/.bin/depcruise"),
    [
      "--config", ".dependency-cruiser.cjs",
      "--ts-config", "tools/fixtures/tsconfig.json",
      "--no-cache",
      "tools/fixtures/packages",
    ],
    { cwd: root, encoding: "utf8" },
  );
}

describe("dependency-cruiser", () => {
  it("flags domain importing persistence as domain-is-pure", () => {
    const result = cruiseFixtures();
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("domain-is-pure");
    expect(result.stdout).toContain("__violation__.ts");
  });

  it("exempts test files in domain, application and ports from the purity rules", () => {
    const result = cruiseFixtures();
    expect(result.stdout).not.toContain("__exempt__.test.ts");
  });
});
