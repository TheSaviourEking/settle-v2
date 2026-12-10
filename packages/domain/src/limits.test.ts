import { parseUsd, usd, type LimitTiers } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { checkLimits, lagosDayStart, receiveCrossesThreshold } from "./limits.js";

const limits: LimitTiers = {
  tiers: {
    "1": { dailyUsd: "200.00", perTxUsd: "150.00", inDailyUsd: "1000.00" },
    "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" },
    "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" },
  },
};
const base = {
  tier: 1,
  limits,
  usedToday: usd(0n),
  available: parseUsd("1000"),
  minUsd: parseUsd("1"),
  corridorMaxUsd: parseUsd("10000"),
};
const check = (amount: string, over: Partial<typeof base> = {}) => checkLimits({ ...base, ...over, amount: parseUsd(amount) });

describe("lagosDayStart", () => {
  it("usage resets at 00:00 Africa/Lagos: 22:59 UTC and 23:00 UTC fall on different days", () => {
    const before = lagosDayStart(new Date("2026-11-19T22:59:59.999Z"));
    const after = lagosDayStart(new Date("2026-11-19T23:00:00Z"));
    expect(before.toISOString()).toBe("2026-11-18T23:00:00.000Z");
    expect(after.toISOString()).toBe("2026-11-19T23:00:00.000Z");
  });
  it("is midnight UTC+1 for a time just after UTC midnight and for midnight itself", () => {
    expect(lagosDayStart(new Date("2026-11-19T00:30:00Z")).toISOString()).toBe("2026-11-18T23:00:00.000Z");
    expect(lagosDayStart(new Date("2026-11-18T23:00:00Z")).toISOString()).toBe("2026-11-18T23:00:00.000Z");
  });
});

describe("checkLimits", () => {
  it("accepts an amount within every limit, including exactly the limits", () => {
    expect(check("50")).toEqual({ ok: true });
    expect(check("1")).toEqual({ ok: true });
    expect(check("150")).toEqual({ ok: true });
  });
  it("AMOUNT_TOO_SMALL below the minimum (and for zero)", () => {
    expect(check("0.99")).toEqual({ ok: false, code: "AMOUNT_TOO_SMALL" });
    expect(check("0")).toEqual({ ok: false, code: "AMOUNT_TOO_SMALL" });
  });
  it("AMOUNT_TOO_LARGE above the tier's per-transaction limit", () => {
    expect(check("150.01")).toEqual({ ok: false, code: "AMOUNT_TOO_LARGE" });
  });
  it("AMOUNT_TOO_LARGE above the corridor maximum when that is lower than the tier's", () => {
    expect(check("500", { tier: 2, corridorMaxUsd: parseUsd("400") })).toEqual({ ok: false, code: "AMOUNT_TOO_LARGE" });
    expect(check("400", { tier: 2, corridorMaxUsd: parseUsd("400") })).toEqual({ ok: true });
  });
  it("a send passes no corridor maximum: only the tier's per-transaction limit applies", () => {
    const noCorridor = { tier: base.tier, limits, usedToday: base.usedToday, minUsd: base.minUsd };
    expect(checkLimits({ ...noCorridor, tier: 2, available: parseUsd("5000"), amount: parseUsd("2000") })).toEqual({ ok: true });
    expect(checkLimits({ ...noCorridor, tier: 2, available: parseUsd("5000"), amount: parseUsd("2000.01") })).toEqual({ ok: false, code: "AMOUNT_TOO_LARGE" });
  });
  it("LIMIT_EXCEEDED when today's use plus this amount passes the daily limit, with what remains", () => {
    expect(check("100", { usedToday: parseUsd("150") })).toEqual({ ok: false, code: "LIMIT_EXCEEDED", remaining: parseUsd("50") });
    expect(check("50", { usedToday: parseUsd("150") })).toEqual({ ok: true });
    expect(check("1", { usedToday: parseUsd("200") })).toEqual({ ok: false, code: "LIMIT_EXCEEDED", remaining: usd(0n) });
  });
  it("remaining never goes negative if usage is already over the limit", () => {
    expect(check("1", { usedToday: parseUsd("250") })).toEqual({ ok: false, code: "LIMIT_EXCEEDED", remaining: usd(0n) });
  });
  it("INSUFFICIENT_BALANCE when the amount exceeds what is available", () => {
    expect(check("100", { available: parseUsd("99.99") })).toEqual({ ok: false, code: "INSUFFICIENT_BALANCE" });
    expect(check("100", { available: parseUsd("100") })).toEqual({ ok: true });
  });
  it("checks in order: min, per-transaction, daily, balance", () => {
    const poor = { available: usd(0n) };
    expect(check("0.5", { ...poor, usedToday: parseUsd("999") })).toMatchObject({ code: "AMOUNT_TOO_SMALL" });
    expect(check("151", { ...poor, usedToday: parseUsd("999") })).toMatchObject({ code: "AMOUNT_TOO_LARGE" });
    expect(check("100", { ...poor, usedToday: parseUsd("150") })).toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(check("100", poor)).toMatchObject({ code: "INSUFFICIENT_BALANCE" });
  });
  it("uses the user's tier, and refuses a tier the config does not define", () => {
    expect(check("1000", { tier: 2 })).toEqual({ ok: true });
    expect(() => check("10", { tier: 4 })).toThrow(RangeError);
  });
});

describe("receiveCrossesThreshold", () => {
  const cross = (tier: number, before: bigint, amount: bigint) => receiveCrossesThreshold({ tier, limits, receivedBefore: usd(before), amount: usd(amount) });
  it("is true only for the deposit that takes the day from at or below the threshold to above it", () => {
    expect(cross(1, 900_000_000n, 200_000_000n)).toBe(true);
    expect(cross(1, 1_100_000_000n, 1n)).toBe(false);
    expect(cross(1, 1_000_000_000n, 1n)).toBe(true);
    expect(cross(1, 999_999_999n, 1n)).toBe(false);
    expect(cross(1, 0n, 1_000_000_000n)).toBe(false);
    expect(cross(2, 0n, 1_000_000_000n)).toBe(false);
    expect(cross(3, 49_999_000_000n, 2_000_000n)).toBe(true);
  });
  it("throws for a tier the config does not define", () => {
    expect(() => cross(4, 0n, 1n)).toThrow(RangeError);
  });
  it("property: across any run of deposits, exactly one crosses, and only when the total ends above the threshold", () => {
    fc.assert(
      fc.property(fc.array(fc.bigInt({ min: 1n, max: 600_000_000n }), { maxLength: 12 }), (deposits) => {
        let total = 0n;
        let crossings = 0;
        for (const d of deposits) {
          if (cross(1, total, d)) crossings += 1;
          total += d;
        }
        expect(crossings).toBe(total > 1_000_000_000n ? 1 : 0);
      }),
    );
  });
});
