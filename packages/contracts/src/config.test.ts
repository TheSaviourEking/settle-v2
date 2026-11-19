import { describe, expect, it } from "vitest";
import { CONFIG_SHAPES } from "./config.js";

describe("CONFIG_SHAPES", () => {
  it("rejects unknown keys and out-of-range or malformed values", () => {
    expect(CONFIG_SHAPES.fee_schedule.safeParse({ cashoutFeeBps: 80, extra: 1 }).success).toBe(false);
    expect(CONFIG_SHAPES.fee_schedule.safeParse({ cashoutFeeBps: 1001 }).success).toBe(false);
    expect(CONFIG_SHAPES.fee_schedule.safeParse({ cashoutFeeBps: 0.5 }).success).toBe(false);
    expect(CONFIG_SHAPES.fee_schedule.safeParse({ cashoutFeeBps: 80 }).success).toBe(true);
    const tier = { dailyUsd: "1.00", perTxUsd: "1.00" };
    expect(CONFIG_SHAPES.limit_tiers.safeParse({ tiers: { "1": tier, "2": tier, "3": tier } }).success).toBe(true);
    expect(CONFIG_SHAPES.limit_tiers.safeParse({ tiers: { "1": tier, "2": tier, "3": { ...tier, dailyUsd: "1,000" } } }).success).toBe(false);
    expect(CONFIG_SHAPES.limit_tiers.safeParse({ tiers: { "1": tier, "2": tier } }).success).toBe(false);
    expect(CONFIG_SHAPES.feature_flags.safeParse({ payoutsPaused: "no", offrampFromAccount: false }).success).toBe(false);
  });
});
