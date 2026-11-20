import { describe, expect, it } from "vitest";
import { CONFIG_SHAPES, limitsConflictWithRisk } from "./config.js";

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
    expect(CONFIG_SHAPES.feature_flags.safeParse({ payoutsPaused: "no", offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false }).success).toBe(false);
  });
});

const t = (dailyUsd: string, perTxUsd: string) => ({ dailyUsd, perTxUsd });
const tiers = (a: ReturnType<typeof t>, b: ReturnType<typeof t>, c: ReturnType<typeof t>) => ({ tiers: { "1": a, "2": b, "3": c } });
const limitsOk = (v: unknown) => CONFIG_SHAPES.limit_tiers.safeParse(v).success;
const risk = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400 };

describe("limit_tiers cross-field rules", () => {
  it("accepts the seeded v1 values", () => {
    expect(limitsOk(tiers(t("200.00", "200.00"), t("2000.00", "2000.00"), t("10000.00", "10000.00")))).toBe(true);
  });
  it("rejects a per-transaction limit above the daily limit", () => {
    expect(limitsOk(tiers(t("100.00", "200.00"), t("2000.00", "2000.00"), t("10000.00", "10000.00")))).toBe(false);
  });
  it("rejects tiers that go down, on either field", () => {
    expect(limitsOk(tiers(t("200.00", "200.00"), t("100.00", "100.00"), t("10000.00", "10000.00")))).toBe(false);
    expect(limitsOk(tiers(t("5000.00", "100.00"), t("5000.00", "50.00"), t("5000.00", "50.00")))).toBe(false); // perTx 100 -> 50
    expect(limitsOk(tiers(t("200.00", "200.00"), t("2000.00", "2000.00"), t("1000.00", "1000.00")))).toBe(false);
  });
  it("accepts equal tiers and rejects zero amounts", () => {
    expect(limitsOk(tiers(t("1.00", "1.00"), t("1.00", "1.00"), t("1.00", "1.00")))).toBe(true);
    expect(limitsOk(tiers(t("0.00", "0.00"), t("2000.00", "2000.00"), t("10000.00", "10000.00")))).toBe(false);
    expect(limitsOk(tiers(t("200.00", "0"), t("2000.00", "2000.00"), t("10000.00", "10000.00")))).toBe(false);
  });
});

describe("risk_settings cross-field rules", () => {
  it("accepts the seeded v1 values and rejects a zero minimum", () => {
    expect(CONFIG_SHAPES.risk_settings.safeParse(risk).success).toBe(true);
    expect(CONFIG_SHAPES.risk_settings.safeParse({ ...risk, minCashoutUsd: "0.00" }).success).toBe(false);
  });
  it("the minimum must fit tier 1's per-transaction limit", () => {
    const limits = CONFIG_SHAPES.limit_tiers.parse(tiers(t("200.00", "200.00"), t("2000.00", "2000.00"), t("10000.00", "10000.00")));
    expect(limitsConflictWithRisk(limits, risk)).toBeNull();
    expect(limitsConflictWithRisk(limits, { ...risk, minCashoutUsd: "200.00" })).toBeNull();
    expect(limitsConflictWithRisk(limits, { ...risk, minCashoutUsd: "200.01" })).not.toBeNull();
  });
  it("risk settings without the phase 4 keys are rejected", () => {
    const { sendFeeBufferBps, sendFeeMinUsd, minSendUsd, sendStaleSeconds, sendResolveSeconds, withdrawCoolingOffSeconds, ...v1 } = risk;
    void [sendFeeBufferBps, sendFeeMinUsd, minSendUsd, sendStaleSeconds, sendResolveSeconds, withdrawCoolingOffSeconds];
    expect(CONFIG_SHAPES.risk_settings.safeParse(v1).success).toBe(false);
    expect(CONFIG_SHAPES.feature_flags.safeParse({ payoutsPaused: false, offrampFromAccount: false }).success).toBe(false);
    expect(CONFIG_SHAPES.feature_flags.safeParse({ payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false }).success).toBe(true);
  });
  it("bounds the phase 4 keys", () => {
    const bad = (patch: object) => CONFIG_SHAPES.risk_settings.safeParse({ ...risk, ...patch }).success;
    expect(bad({ sendFeeBufferBps: 9999 })).toBe(false);
    expect(bad({ sendFeeBufferBps: 50001 })).toBe(false);
    expect(bad({ sendFeeBufferBps: 10000 })).toBe(true);
    expect(bad({ sendFeeMinUsd: "0.00" })).toBe(false);
    expect(bad({ minSendUsd: "0" })).toBe(false);
    expect(bad({ sendResolveSeconds: 3599 })).toBe(false);
    expect(bad({ sendResolveSeconds: 604801 })).toBe(false);
    expect(bad({ sendStaleSeconds: 86401 })).toBe(false);
    expect(bad({ withdrawCoolingOffSeconds: -1 })).toBe(false);
  });
  it("minSendUsd above tier 1 per-transaction is a conflict", () => {
    const limits = CONFIG_SHAPES.limit_tiers.parse(tiers(t("200.00", "200.00"), t("2000.00", "2000.00"), t("10000.00", "10000.00")));
    expect(limitsConflictWithRisk(limits, { ...risk, minSendUsd: "200.00" })).toBeNull();
    expect(limitsConflictWithRisk(limits, { ...risk, minSendUsd: "200.01" })).toMatch(/minSendUsd/);
  });
});
