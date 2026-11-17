import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { markGeometry, markPaths } from "./mark.js";

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(here, "../../../docs/v2/design/settle-app.html"), "utf8");

/** Slice the prototype's pure helpers (rng .. markPaths) out of its script and evaluate them alone. */
function loadPrototype(): (seed: string, size: number) => string[] & { bz: boolean } {
  const start = html.indexOf("function rng(");
  const end = html.indexOf("function markSVG(");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const source = html.slice(start, end);
  for (const name of ["rng", "pick", "TAU", "curve", "polar", "markPaths"]) {
    expect(source).toContain(name);
  }
  const context = vm.createContext({});
  vm.runInContext(source, context);
  return vm.runInContext("markPaths", context) as never;
}

const proto = loadPrototype();

describe("markPaths", () => {
  for (const seed of ["settle", "ada", "STL-4Q7K-2291"]) {
    for (const size of [24, 64, 200]) {
      it(`matches the prototype for "${seed}" at ${size}`, () => {
        const expected = proto(seed, size);
        expect(markPaths(seed, size)).toEqual(Array.from(expected));
        expect(markGeometry(seed, size).bezel).toBe(expected.bz);
      });
    }
  }

  it("is case- and whitespace-insensitive", () => {
    expect(markPaths("  ADA ", 64)).toEqual(markPaths("ada", 64));
    expect(markPaths("Settle", 200)).toEqual(markPaths("settle", 200));
  });

  it("falls back to the settle mark for an empty seed", () => {
    expect(markPaths("", 64)).toEqual(markPaths("settle", 64));
  });

  it("gives different people different marks", () => {
    expect(markPaths("ada", 64)).not.toEqual(markPaths("tunde", 64));
  });
});
