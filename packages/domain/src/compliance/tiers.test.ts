import { describe, expect, it } from "vitest";
import { tierFor, tiersOpenAbove } from "./tiers.js";

describe("tierFor", () => {
  it("is tier 1 without the second check, whatever else is on file", () => {
    for (const documentApproved of [true, false]) for (const hasAddress of [true, false]) {
      expect(tierFor({ tier2Check: false, tier2IdsComplete: true, documentApproved, hasAddress })).toBe(1);
    }
  });
  it("is tier 2 after the check, and tier 3 only with an approved document and an address", () => {
    expect(tierFor({ tier2Check: true, tier2IdsComplete: true, documentApproved: false, hasAddress: false })).toBe(2);
    expect(tierFor({ tier2Check: true, tier2IdsComplete: true, documentApproved: true, hasAddress: false })).toBe(2);
    expect(tierFor({ tier2Check: true, tier2IdsComplete: true, documentApproved: false, hasAddress: true })).toBe(2);
    expect(tierFor({ tier2Check: true, tier2IdsComplete: true, documentApproved: true, hasAddress: true })).toBe(3);
  });
  it("is at most tier 2 while a required Tier 2 ID is missing (R3)", () => {
    expect(tierFor({ tier2Check: true, tier2IdsComplete: true, documentApproved: true, hasAddress: true })).toBe(3);
    expect(tierFor({ tier2Check: true, tier2IdsComplete: false, documentApproved: true, hasAddress: true })).toBe(2);
    expect(tierFor({ tier2Check: true, tier2IdsComplete: false, documentApproved: false, hasAddress: false })).toBe(2);
    expect(tierFor({ tier2Check: false, tier2IdsComplete: true, documentApproved: true, hasAddress: true })).toBe(1);
  });
});

describe("tiersOpenAbove", () => {
  const on = { tier2Enabled: true, tier3Enabled: true };
  it("lists the enabled higher tiers, lowest first", () => {
    expect(tiersOpenAbove(1, on)).toEqual([2, 3]);
    expect(tiersOpenAbove(2, on)).toEqual([3]);
    expect(tiersOpenAbove(3, on)).toEqual([]);
    expect(tiersOpenAbove(1, { tier2Enabled: true, tier3Enabled: false })).toEqual([2]);
  });
  it("Tier 3 is reached through Tier 2: none for Tier 1 while Tier 2 is off", () => {
    expect(tiersOpenAbove(1, { tier2Enabled: false, tier3Enabled: true })).toEqual([]);
    expect(tiersOpenAbove(2, { tier2Enabled: false, tier3Enabled: true })).toEqual([3]);
    expect(tiersOpenAbove(2, { tier2Enabled: true, tier3Enabled: false })).toEqual([]);
  });
});
