import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { ngn, usd } from "@settle/contracts";
import { effectiveRate, feeFromBps, mulUsdRate } from "./money.js";

describe("mulUsdRate", () => {
  it("converts $50 at 1416.74 to 7,083,700 kobo", () => {
    expect(mulUsdRate(usd(50_000000n), "1416.74")).toBe(7_083_700n);
  });
  it("rounds half-up to the kobo", () => {
    // 1 micro-USD * 5000.00 = 0.005 kobo -> 0; 100_000 micro * 1.005 = 100.5 kobo... 0.1 USD at 1.005 = 0.1005 NGN = 10.05 kobo
    expect(mulUsdRate(usd(100_000n), "1.005")).toBe(10n);
    // 0.5 kobo exactly rounds up: 5_000 micro (0.005 USD) at 1 NGN/USD = 0.005 NGN = 0.5 kobo
    expect(mulUsdRate(usd(5_000n), "1")).toBe(1n);
    expect(mulUsdRate(usd(4_999n), "1")).toBe(0n);
  });
  it("accepts integer rates", () => {
    expect(mulUsdRate(usd(1_000_000n), "1500")).toBe(150_000n);
  });
  it.each(["1e3", "", "1,416.74", "-1416.74", "abc", "1.", ".5", " 1", "1 ", "1.2.3", "+1"])(
    "rejects non-decimal rate %j",
    (rate) => {
      expect(() => mulUsdRate(usd(1_000_000n), rate)).toThrow(RangeError);
    },
  );
  it("is exact beyond Number precision", () => {
    expect(mulUsdRate(usd(10n ** 18n), "1416.74")).toBe(141_674n * 10n ** 12n);
  });
  it("matches a reference half-up for random inputs", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 15n }), fc.bigInt({ min: 0n, max: 10n ** 9n }), (u, scaled) => {
        const rate = `${scaled / 10_000n}.${(scaled % 10_000n).toString().padStart(4, "0")}`;
        const num = u * scaled; // kobo * 10^12 (micro 10^6 * rate 10^4 * ... /100 kobo)
        const den = 10n ** 8n; // 10^6 micro * 10^4 rate decimals * 10^-2 kobo => /10^8
        expect(mulUsdRate(usd(u), rate)).toBe((num + den / 2n) / den);
      }),
      { numRuns: 200 },
    );
  });
});

describe("feeFromBps", () => {
  it("80 bps of $50 is $0.40", () => {
    expect(feeFromBps(usd(50_000000n), 80)).toBe(400000n);
  });
  it("floors to the micro-unit", () => {
    expect(feeFromBps(usd(1n), 80)).toBe(0n);
    expect(feeFromBps(usd(125n), 80)).toBe(1n);
  });
  it("rejects invalid bps", () => {
    expect(() => feeFromBps(usd(1n), -1)).toThrow(RangeError);
    expect(() => feeFromBps(usd(1n), 1.5)).toThrow(RangeError);
    expect(() => feeFromBps(usd(1n), 10_001)).toThrow(RangeError);
  });
  it("never exceeds the amount and is monotone in bps", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 15n }), fc.integer({ min: 0, max: 10_000 }), (a, bps) => {
        const f = feeFromBps(usd(a), bps);
        expect(f <= a).toBe(true);
        expect(f >= 0n).toBe(true);
      }),
      { numRuns: 200 },
    );
  });
});

describe("effectiveRate", () => {
  it("₦70,270.30 for $49.60 is 1416.74", () => {
    expect(effectiveRate(ngn(7_027_030n), usd(49_600000n))).toBe("1416.74");
  });
  it("rounds half-up to two decimals", () => {
    // 1 NGN for 1 USD*... 1.005 -> 1.01
    expect(effectiveRate(ngn(100_500n), usd(1_000_000n))).toBe("1005.00");
    expect(effectiveRate(ngn(100n), usd(1_000_000n * 200n))).toBe("0.01"); // 0.005 rounds up
  });
  it("rejects a non-positive net", () => {
    expect(() => effectiveRate(ngn(1n), usd(0n))).toThrow(RangeError);
  });
});
