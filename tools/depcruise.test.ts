import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

type Cruise = { status: number | null; stdout: string };
let cruise: Promise<Cruise> | undefined;

/**
 * One depcruise run over the fixtures, shared by every test and awaited (never spawnSync: a blocked
 * worker thread misses vitest's RPC heartbeat when a parallel turbo run starves the CPU).
 */
function cruiseFixtures(): Promise<Cruise> {
  cruise ??= new Promise<Cruise>((done, fail) => {
    const p = spawn(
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
    { cwd: root },
    );
    let stdout = "";
    p.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    p.stderr.resume();
    p.on("error", fail);
    p.on("close", (status) => done({ status, stdout }));
  });
  return cruise;
}

describe("dependency-cruiser", () => {
  it("flags domain importing persistence as domain-is-pure", async () => {
    const result = await cruiseFixtures();
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("domain-is-pure");
    expect(result.stdout).toContain("__violation__.ts");
  });

  it("exempts test files in domain, application and ports from the purity rules", async () => {
    const result = await cruiseFixtures();
    expect(result.stdout).not.toContain("__exempt__.test.ts");
  });

  it("flags contracts importing any workspace package as contracts-standalone", async () => {
    const result = await cruiseFixtures();
    expect(result.stdout).toMatch(/contracts-standalone[^\n]*__contracts_violation__\.ts/);
  });

  it("flags persistence, adapters and fakes importing an app as infra-never-imports-apps", async () => {
    const { stdout } = await cruiseFixtures();
    for (const pkg of ["persistence", "fakes", "adapter-evm"]) {
      expect(stdout).toMatch(new RegExp(`infra-never-imports-apps[^\\n]*packages/${pkg}/src/__infra_violation__\\.ts`));
    }
  });

  it("resolves @settle/fakes/conformance to its source, so the purity rules see it", async () => {
    const { stdout } = await cruiseFixtures();
    expect(stdout).toMatch(/application-no-infra[^\n]*__conformance_violation__\.ts → packages\/fakes\/src\/conformance\/index\.ts/);
  });

  it("flags an app importing @settle/adapter-escrow/breakglass as breakglass-stays-offline", async () => {
    const { stdout } = await cruiseFixtures();
    expect(stdout).toMatch(/breakglass-stays-offline[^\n]*apps\/api\/src\/__breakglass_violation__\.ts/);
  });

  it("flags any importer of the breakglass entry outside the allowlist, not only apps and packages", async () => {
    const { stdout } = await cruiseFixtures();
    expect(stdout).toMatch(/breakglass-stays-offline[^\n]*scripts\/__breakglass_violation__\.ts/);
  });

  it("@simplewebauthn/server imported outside adapter-webauthn is refused", async () => {
    const { stdout } = await cruiseFixtures();
    expect(stdout).toMatch(/webauthn-in-adapter-only[^\n]*packages\/application\/src\/__webauthn_violation__\.ts → @simplewebauthn\/server/);
    expect(stdout).not.toContain("__webauthn_allowed__.ts");
  });

  it("@simplewebauthn/browser imported outside apps/web is refused", async () => {
    const { stdout } = await cruiseFixtures();
    expect(stdout).toMatch(/webauthn-in-adapter-only[^\n]*packages\/application\/src\/__webauthn_violation__\.ts → @simplewebauthn\/browser/);
    expect(stdout).not.toContain("__webauthn_browser_allowed__.ts");
  });

  it("allows the offline break-glass tool (tools/escrow) to import the breakglass entry", async () => {
    const { stdout } = await cruiseFixtures();
    expect(stdout).not.toContain("__breakglass_allowed__.ts");
  });
});
