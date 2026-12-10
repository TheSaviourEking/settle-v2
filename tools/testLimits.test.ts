import { readdirSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const read = (p: string): string => readFileSync(resolve(root, p), "utf8");

/** Every package whose tests clone a Postgres database: its vitest config runs the persistence global setup. */
const dbPackages = ["packages", "apps", "tools"].flatMap((d) =>
  readdirSync(resolve(root, d), { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(resolve(root, d, e.name, "vitest.config.ts")))
    .map((e) => `${d}/${e.name}`)
    .filter((p) => /globalSetup/.test(read(`${p}/vitest.config.ts`))),
);

describe("database test concurrency", () => {
  it("finds the database packages", () => {
    expect(dbPackages.sort()).toEqual(["apps/api", "apps/worker", "packages/adapter-escrow", "packages/application", "packages/fakes", "packages/persistence", "tools/config", "tools/escrow", "tools/ops"]);
  });

  it.each(dbPackages)("%s uses the shared DB test limits (bounded workers, template-clone headroom)", (p) => {
    const cfg = read(`${p}/vitest.config.ts`);
    expect(cfg).toMatch(/\.\.\.DB_TEST_LIMITS/);
    // Nothing after the spread loosens them again.
    expect(cfg).not.toMatch(/maxWorkers|minWorkers|hookTimeout/);
  });

  it.each(dbPackages)("%s runs the stall watch, so a failure during a host freeze says so", (p) => {
    const cfg = read(`${p}/vitest.config.ts`);
    expect(cfg).toMatch(p === "packages/persistence" ? /setupFiles: \["\.\/src\/test\/stallWatchSetup\.ts"\]/ : /setupFiles: \["@settle\/persistence\/testing\/stall-watch"\]/);
  });

  it("the shared limits cap each package at 2 workers and give the clone 5 minutes", async () => {
    const { DB_TEST_LIMITS } = (await import("../packages/persistence/src/test/vitestLimits")) as {
      DB_TEST_LIMITS: { maxWorkers: number; minWorkers: number; hookTimeout: number; testTimeout: number };
    };
    expect(DB_TEST_LIMITS.maxWorkers).toBeLessThanOrEqual(2);
    expect(DB_TEST_LIMITS.minWorkers).toBe(1);
    expect(DB_TEST_LIMITS.hookTimeout).toBeGreaterThanOrEqual(300_000);
    expect(DB_TEST_LIMITS.testTimeout).toBeGreaterThanOrEqual(60_000);
  });
});
