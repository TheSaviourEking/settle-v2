import { usd } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { parseProviderNgn, parseProviderUsd, usdToDecimal } from "./amounts.js";

describe("amounts", () => {
  it("formats the shortest exact decimal", () => {
    expect(usdToDecimal(usd(50_000_000n))).toBe("50");
    expect(usdToDecimal(usd(12_500_000n))).toBe("12.5");
    expect(usdToDecimal(usd(1n))).toBe("0.000001");
    expect(usdToDecimal(usd(0n))).toBe("0");
  });
  it("throws on a negative amount", () => {
    expect(() => usdToDecimal(usd(-1n))).toThrow();
  });
  it("parses exactly or not at all", () => {
    expect(parseProviderUsd("0.05")).toBe(50_000n);
    expect(parseProviderUsd("0.0000005")).toBeUndefined();
    expect(parseProviderUsd("0.0000010")).toBe(1n);
    expect(parseProviderNgn("70253.7")).toBe(7_025_370n);
    expect(parseProviderNgn("1.005")).toBeUndefined();
    expect(parseProviderNgn("1e3")).toBeUndefined();
    expect(parseProviderNgn("-1")).toBeUndefined();
  });
});
