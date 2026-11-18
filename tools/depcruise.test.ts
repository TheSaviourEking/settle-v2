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
      "tools/fixtures/apps",
      "tools/fixtures/tools",
      "tools/fixtures/scripts",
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

  it("flags contracts importing any workspace package as contracts-standalone", () => {
    const result = cruiseFixtures();
    expect(result.stdout).toMatch(/contracts-standalone[^\n]*__contracts_violation__\.ts/);
  });

  it("flags persistence, adapters and fakes importing an app as infra-never-imports-apps", () => {
    const { stdout } = cruiseFixtures();
    for (const pkg of ["persistence", "fakes", "adapter-evm"]) {
      expect(stdout).toMatch(new RegExp(`infra-never-imports-apps[^\\n]*packages/${pkg}/src/__infra_violation__\\.ts`));
    }
  });

  it("resolves @settle/fakes/conformance to its source, so the purity rules see it", () => {
    const { stdout } = cruiseFixtures();
    expect(stdout).toMatch(/application-no-infra[^\n]*__conformance_violation__\.ts → packages\/fakes\/src\/conformance\/index\.ts/);
  });

  it("flags an app importing @settle/adapter-escrow/breakglass as breakglass-stays-offline", () => {
    const { stdout } = cruiseFixtures();
    expect(stdout).toMatch(/breakglass-stays-offline[^\n]*apps\/api\/src\/__breakglass_violation__\.ts/);
  });

  it("flags any importer of the breakglass entry outside the allowlist, not only apps and packages", () => {
    const { stdout } = cruiseFixtures();
    expect(stdout).toMatch(/breakglass-stays-offline[^\n]*scripts\/__breakglass_violation__\.ts/);
  });

  it("allows the offline break-glass tool (tools/escrow) to import the breakglass entry", () => {
    const { stdout } = cruiseFixtures();
    expect(stdout).not.toContain("__breakglass_allowed__.ts");
  });
});
