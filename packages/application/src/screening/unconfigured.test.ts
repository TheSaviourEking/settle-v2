import { describe, expect, it } from "vitest";
import { createUnconfiguredScreening } from "./unconfigured.js";

describe("createUnconfiguredScreening", () => {
  it("unconfigured screening is always unknown", async () => {
    const s = createUnconfiguredScreening();
    for (const chain of ["base", "ethereum", "bsc", "solana"] as const) {
      expect(await s.screenAddress({ chain, address: "0x" + "a".repeat(40) })).toEqual({
        kind: "unknown",
        evidence: "no screening provider configured",
      });
    }
    expect(s.manifest.provider).toMatch(/\S/);
  });
});
