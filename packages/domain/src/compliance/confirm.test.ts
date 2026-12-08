import { describe, expect, it } from "vitest";
import { confirmVerdict } from "./confirm.js";
import { missingTier2Ids } from "./tiers.js";

const m = (match: boolean, confidence: number | null = match ? 100 : 0) => ({ match, confidence });

describe("confirmVerdict", () => {
  it("is a match only with both names at or above the confidence and a matching date of birth", () => {
    expect(confirmVerdict({ firstName: m(true), lastName: m(true), dob: m(true, null) }, 90)).toBe("match");
    expect(confirmVerdict({ firstName: m(true, 90), lastName: m(true, 90), dob: m(true, 100) }, 90)).toBe("match");
  });
  it("is partial for anything short of a match that is not clearly another person", () => {
    expect(confirmVerdict({ firstName: m(true, 89), lastName: m(true), dob: m(true, null) }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(true, null), lastName: m(true), dob: m(true, null) }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(false), lastName: m(true), dob: m(true, null) }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(true), lastName: m(true), dob: m(false, null) }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(true), lastName: m(true), dob: null }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(false), lastName: m(false), dob: null }, 90)).toBe("partial");
  });
  // The last name is held to the same rule as the first name.
  it("a last name one below the confidence is partial", () => {
    expect(confirmVerdict({ firstName: m(true), lastName: m(true, 89), dob: m(true, null) }, 90)).toBe("partial");
  });
  it("a last name that does not match is partial", () => {
    expect(confirmVerdict({ firstName: m(true), lastName: m(false), dob: m(true, null) }, 90)).toBe("partial");
  });
  it("a last name with no confidence is partial", () => {
    expect(confirmVerdict({ firstName: m(true), lastName: m(true, null), dob: m(true, null) }, 90)).toBe("partial");
  });
  it("a first name that matches is never no_match, whatever the last name and date of birth say", () => {
    expect(confirmVerdict({ firstName: m(true), lastName: m(false), dob: m(false, null) }, 90)).toBe("partial");
  });
  it("is no_match only when neither name nor the date of birth matches", () => {
    expect(confirmVerdict({ firstName: m(false), lastName: m(false), dob: m(false, null) }, 90)).toBe("no_match");
    expect(confirmVerdict({ firstName: m(false), lastName: m(true), dob: m(false, null) }, 90)).toBe("partial");
  });
});

describe("missingTier2Ids", () => {
  it("lists each kind not on file, NIN first, with the flag on", () => {
    expect(missingTier2Ids({ hasBvn: true, hasNin: false }, true)).toEqual(["nin"]);
    expect(missingTier2Ids({ hasBvn: false, hasNin: true }, true)).toEqual(["bvn"]);
    expect(missingTier2Ids({ hasBvn: false, hasNin: false }, true)).toEqual(["nin", "bvn"]);
    expect(missingTier2Ids({ hasBvn: true, hasNin: true }, true)).toEqual([]);
  });
  it("with the flag off, either ID is enough, and a NIN is asked for when none is held", () => {
    expect(missingTier2Ids({ hasBvn: true, hasNin: false }, false)).toEqual([]);
    expect(missingTier2Ids({ hasBvn: false, hasNin: true }, false)).toEqual([]);
    expect(missingTier2Ids({ hasBvn: false, hasNin: false }, false)).toEqual(["nin"]);
  });
});
