import { describe, expect, it } from "vitest";
import { USD_ZERO, addUsd, formatNgn, formatUsd, parseUsd, subUsd, usd, type Ngn } from "./money.js";

describe("parseUsd", () => {
  it("parses whole, fractional and minimal amounts", () => {
    expect(parseUsd("400")).toBe(400_000_000n);
    expect(parseUsd("1648.5")).toBe(1_648_500_000n);
    expect(parseUsd("0.000001")).toBe(1n);
  });
  it("rejects more than 6 decimals, negatives and exponents", () => {
    expect(() => parseUsd("0.0000001")).toThrow();
    expect(() => parseUsd("-1")).toThrow();
    expect(() => parseUsd("1e3")).toThrow();
  });
});

describe("formatUsd", () => {
  it("formats with grouping and cents", () => {
    expect(formatUsd(usd(1_648_500_000n))).toBe("$1,648.50");
  });
  it("truncates toward zero: a shown amount never exceeds what was credited", () => {
    expect(formatUsd(usd(5_000n))).toBe("$0.00");
    expect(formatUsd(usd(1_005_000n))).toBe("$1.00");
    expect(formatUsd(usd(9_999n))).toBe("$0.00");
    expect(formatUsd(usd(1_999_999n))).toBe("$1.99");
    expect(formatUsd(usd(10_000n))).toBe("$0.01");
  });
  it("truncates negatives toward zero and never shows -$0.00", () => {
    expect(formatUsd(usd(-1_005_000n))).toBe("-$1.00");
    expect(formatUsd(usd(-9_999n))).toBe("$0.00");
  });
});

describe("arithmetic", () => {
  it("adds and subtracts", () => {
    expect(addUsd(usd(2n), usd(3n))).toBe(5n);
    expect(subUsd(usd(5n), usd(3n))).toBe(2n);
    expect(USD_ZERO).toBe(0n);
  });
});

describe("formatNgn", () => {
  it("shows kobo as 2 decimals", () => {
    expect(formatNgn(57_154_000n as Ngn)).toBe("₦571,540.00");
  });
});
