import { describe, expect, it } from "vitest";
import { tierFor } from "./tiers.js";

describe("tierFor", () => {
  it("is tier 1 without the second check, whatever else is on file", () => {
    for (const documentApproved of [true, false]) for (const hasAddress of [true, false]) {
      expect(tierFor({ tier2Check: false, documentApproved, hasAddress })).toBe(1);
    }
  });
  it("is tier 2 after the check, and tier 3 only with an approved document and an address", () => {
    expect(tierFor({ tier2Check: true, documentApproved: false, hasAddress: false })).toBe(2);
    expect(tierFor({ tier2Check: true, documentApproved: true, hasAddress: false })).toBe(2);
    expect(tierFor({ tier2Check: true, documentApproved: false, hasAddress: true })).toBe(2);
    expect(tierFor({ tier2Check: true, documentApproved: true, hasAddress: true })).toBe(3);
  });
});
