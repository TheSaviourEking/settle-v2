import { describe, expect, it } from "vitest";
import { CONFIG_READ_SHAPES, CONFIG_SHAPES, limitsConflictWithRisk } from "./config.js";

describe("CONFIG_SHAPES", () => {
  it("rejects unknown keys and out-of-range or malformed values", () => {
    expect(CONFIG_SHAPES.fee_schedule.safeParse({ cashoutFeeBps: 80, extra: 1 }).success).toBe(false);
    expect(CONFIG_SHAPES.fee_schedule.safeParse({ cashoutFeeBps: 1001 }).success).toBe(false);
    expect(CONFIG_SHAPES.fee_schedule.safeParse({ cashoutFeeBps: 0.5 }).success).toBe(false);
    expect(CONFIG_SHAPES.fee_schedule.safeParse({ cashoutFeeBps: 80 }).success).toBe(true);
    const tier = { dailyUsd: "1.00", perTxUsd: "1.00", inDailyUsd: "1.00" };
    expect(CONFIG_SHAPES.limit_tiers.safeParse({ tiers: { "1": tier, "2": tier, "3": tier } }).success).toBe(true);
    expect(CONFIG_SHAPES.limit_tiers.safeParse({ tiers: { "1": tier, "2": tier, "3": { ...tier, dailyUsd: "1,000" } } }).success).toBe(false);
    expect(CONFIG_SHAPES.limit_tiers.safeParse({ tiers: { "1": tier, "2": tier } }).success).toBe(false);
    expect(CONFIG_SHAPES.feature_flags.safeParse({ payoutsPaused: "no", offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }).success).toBe(false);
  });
});

const t = (dailyUsd: string, perTxUsd: string, inDailyUsd = "1000.00") => ({ dailyUsd, perTxUsd, inDailyUsd });
const tiers = (a: ReturnType<typeof t>, b: ReturnType<typeof t>, c: ReturnType<typeof t>) => ({ tiers: { "1": a, "2": b, "3": c } });
const limitsOk = (v: unknown) => CONFIG_SHAPES.limit_tiers.safeParse(v).success;
const risk = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };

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
    const { sendFeeBufferBps, sendFeeMinUsd, minSendUsd, sendStaleSeconds, sendResolveSeconds, withdrawCoolingOffSeconds, recoveryHoldSeconds, recoveryAttemptSeconds, notMeTokenTtlSeconds, bvnMinConfidence, sanctionsMinAddresses, sanctionsMaxDropPct, ...v1 } = risk;
    void [sendFeeBufferBps, sendFeeMinUsd, minSendUsd, sendStaleSeconds, sendResolveSeconds, withdrawCoolingOffSeconds, recoveryHoldSeconds, recoveryAttemptSeconds, notMeTokenTtlSeconds, bvnMinConfidence, sanctionsMinAddresses, sanctionsMaxDropPct];
    expect(CONFIG_SHAPES.risk_settings.safeParse(v1).success).toBe(false);
    expect(CONFIG_SHAPES.feature_flags.safeParse({ payoutsPaused: false, offrampFromAccount: false }).success).toBe(false);
    expect(CONFIG_SHAPES.feature_flags.safeParse({ payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }).success).toBe(true);
    // The phase 4 flags alone are no longer enough.
    expect(CONFIG_SHAPES.feature_flags.safeParse({ payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false }).success).toBe(false);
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
  it("notMeTokenTtlSeconds accepts 30 days", () => {
    const ok = (n: number) => CONFIG_SHAPES.risk_settings.safeParse({ ...risk, notMeTokenTtlSeconds: n }).success;
    expect(ok(2_592_000)).toBe(true);
    expect(ok(3_600)).toBe(true);
    expect(ok(7_776_000)).toBe(true);
    expect(ok(3_599)).toBe(false);
    expect(ok(7_776_001)).toBe(false);
    expect(ok(1.5)).toBe(false);
  });
  it("bounds the recovery seconds", () => {
    const bad = (patch: object) => CONFIG_SHAPES.risk_settings.safeParse({ ...risk, ...patch }).success;
    expect(bad({ recoveryHoldSeconds: 86401 })).toBe(false);
    expect(bad({ recoveryAttemptSeconds: -1 })).toBe(false);
  });
});

describe("limit_tiers inDailyUsd", () => {
  it("limit tiers need inDailyUsd and keep it ascending", () => {
    const withIn = (a: string, b: string, c: string) => tiers(t("200.00", "200.00", a), t("2000.00", "2000.00", b), t("10000.00", "10000.00", c));
    expect(limitsOk(withIn("1000.00", "10000.00", "50000.00"))).toBe(true);
    expect(limitsOk(withIn("1000.00", "1000.00", "1000.00"))).toBe(true);
    expect(limitsOk(withIn("1000.00", "500.00", "50000.00"))).toBe(false);
    expect(limitsOk(withIn("0.00", "10000.00", "50000.00"))).toBe(false);
    const missing = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00" }, "2": t("2000.00", "2000.00"), "3": t("10000.00", "10000.00") } };
    expect(limitsOk(missing)).toBe(false);
  });
});

describe("tier 2 identity settings", () => {
  it("tier2RequiresBvn and bvnMinConfidence are required, and bvnMinConfidence stays within 50 to 100", () => {
    const flags = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };
    expect(CONFIG_SHAPES.feature_flags.safeParse(flags).success).toBe(true);
    expect(CONFIG_SHAPES.feature_flags.safeParse({ ...flags, tier2RequiresBvn: false }).success).toBe(true);
    const { tier2RequiresBvn, ...noBvnFlag } = flags;
    void tier2RequiresBvn;
    expect(CONFIG_SHAPES.feature_flags.safeParse(noBvnFlag).success).toBe(false);
    expect(CONFIG_SHAPES.feature_flags.safeParse({ ...flags, tier2RequiresBvn: "yes" }).success).toBe(false);

    const ok = (patch: object) => CONFIG_SHAPES.risk_settings.safeParse({ ...risk, ...patch }).success;
    const { bvnMinConfidence, ...noConfidence } = risk;
    void bvnMinConfidence;
    expect(CONFIG_SHAPES.risk_settings.safeParse(noConfidence).success).toBe(false);
    expect(ok({ bvnMinConfidence: 50 })).toBe(true);
    expect(ok({ bvnMinConfidence: 100 })).toBe(true);
    expect(ok({ bvnMinConfidence: 49 })).toBe(false);
    expect(ok({ bvnMinConfidence: 101 })).toBe(false);
    expect(ok({ bvnMinConfidence: 90.5 })).toBe(false);
  });
});

describe("sanctions list settings", () => {
  it("sanctionsMinAddresses and sanctionsMaxDropPct are required whole numbers in range", () => {
    const ok = (patch: object) => CONFIG_SHAPES.risk_settings.safeParse({ ...risk, ...patch }).success;
    expect(ok({})).toBe(true);
    const { sanctionsMinAddresses, sanctionsMaxDropPct, ...neither } = risk;
    void [sanctionsMinAddresses, sanctionsMaxDropPct];
    expect(CONFIG_SHAPES.risk_settings.safeParse(neither).success).toBe(false);
    expect(CONFIG_SHAPES.risk_settings.safeParse({ ...neither, sanctionsMinAddresses: 1000 }).success).toBe(false);
    expect(CONFIG_SHAPES.risk_settings.safeParse({ ...neither, sanctionsMaxDropPct: 20 }).success).toBe(false);

    expect(ok({ sanctionsMinAddresses: 1 })).toBe(true);
    expect(ok({ sanctionsMinAddresses: 0 })).toBe(false);
    expect(ok({ sanctionsMinAddresses: 999.5 })).toBe(false);
    expect(ok({ sanctionsMaxDropPct: 1 })).toBe(true);
    expect(ok({ sanctionsMaxDropPct: 100 })).toBe(true);
    expect(ok({ sanctionsMaxDropPct: 0 })).toBe(false);
    expect(ok({ sanctionsMaxDropPct: 101 })).toBe(false);
    expect(ok({ sanctionsMaxDropPct: 20.5 })).toBe(false);
  });
});

describe("reconciliation and adjustment settings", () => {
  const RECON = { reconInfoBelowUsd: "1.00", reconStuckSeconds: 1800, reconPayoutFeeAllowanceUsd: "0.50", adjustmentOwnerAboveUsd: "100.00", adjustmentMaxUsd: "10000.00" };
  const ok = (patch: object) => CONFIG_SHAPES.risk_settings.safeParse({ ...risk, ...patch }).success;

  it("adjustmentMaxUsd must be at least adjustmentOwnerAboveUsd", () => {
    expect(ok({ adjustmentOwnerAboveUsd: "100.00", adjustmentMaxUsd: "100.00" })).toBe(true);
    expect(ok({ adjustmentOwnerAboveUsd: "100.00", adjustmentMaxUsd: "99.99" })).toBe(false);
  });

  it("bounds the recon keys", () => {
    expect(ok({ reconStuckSeconds: 299 })).toBe(false);
    expect(ok({ reconStuckSeconds: 300 })).toBe(true);
    expect(ok({ reconStuckSeconds: 86_401 })).toBe(false);
    expect(ok({ reconInfoBelowUsd: "0.00" })).toBe(false);
    expect(ok({ reconPayoutFeeAllowanceUsd: "0" })).toBe(false);
  });

  it("a risk_settings value without the recon keys parses with the seeded defaults", () => {
    for (const shape of [CONFIG_SHAPES.risk_settings, CONFIG_READ_SHAPES.risk_settings]) {
      expect(shape.parse(risk)).toMatchObject(RECON);
      // A stored key wins.
      expect(shape.parse({ ...risk, reconStuckSeconds: 600, adjustmentMaxUsd: "500.00" })).toMatchObject({ ...RECON, reconStuckSeconds: 600, adjustmentMaxUsd: "500.00" });
    }
  });

  it("a risk_settings version stored before 0035 reads the seeded recon defaults", () => {
    const { sanctionsMinAddresses, sanctionsMaxDropPct, ...before } = risk;
    void [sanctionsMinAddresses, sanctionsMaxDropPct];
    const read = CONFIG_READ_SHAPES.risk_settings.parse(before);
    expect(read).toMatchObject({ ...RECON, sanctionsMinAddresses: 1000 });
  });
});
