import { describe, expect, it } from "vitest";
import { exampleNairaKobo, feeMicros, holdText, percentText, readSerial, tierFor } from "./site";

describe("the public site's figures", () => {
  it("fees come from the basis points, to the cent", () => {
    expect([0, 80, 100, 125].map(percentText)).toEqual(["0", "0.8", "1", "1.25"]);
    expect(feeMicros("400000000", 80)).toBe("3200000");
    expect(feeMicros("1010000", 80)).toBe("10000"); // $0.00808 shows as $0.01
    expect(feeMicros("400000000", 0)).toBe("0");
  });
  it("the worked example follows the fee", () => {
    expect(exampleNairaKobo(80)).toBe("14054061");
    expect(exampleNairaKobo(0)).toBe("14167400");
  });
  it("says how long a quote holds", () => {
    expect([60, 300, 90].map(holdText)).toEqual(["1 minute", "5 minutes", "90 seconds"]);
  });
  it("finds the tier an amount needs", () => {
    const tiers = [
      { tier: 1, dailyUsd: "200000000", open: true },
      { tier: 2, dailyUsd: "2000000000", open: true },
    ];
    expect(tierFor("200000000", tiers)?.tier).toBe(1);
    expect(tierFor("200000001", tiers)?.tier).toBe(2);
    expect(tierFor("2000000001", tiers)).toBeUndefined();
  });
});

describe("a typed receipt number", () => {
  it("is read however it is spaced or cased", () => {
    for (const s of ["STL-4Q7K-2291", "stl-4q7k-2291", " stl 4q7k 2291 ", "stl4q7k2291"]) expect(readSerial(s)).toBe("STL-4Q7K-2291");
  });
  it("anything else is not one", () => {
    for (const s of ["", "STL", "STL-4Q7K-229", "STL-4Q7K-22911", "ABC-4Q7K-2291", "<script>"]) expect(readSerial(s)).toBeUndefined();
  });
});
