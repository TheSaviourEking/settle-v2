import { ConfigMissingError } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "./resolve.js";

const t = useTestDb();
const NOW = new Date("2026-11-19T10:00:00Z");

async function seedAll(effectiveFrom = "1970-01-01") {
  const rows = [
    ["fee_schedule", { cashoutFeeBps: 80 }],
    ["limit_tiers", { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } }],
    ["risk_settings", { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }],
    ["feature_flags", { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }],
  ] as const;
  for (const [kind, value] of rows) {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values (${kind}, 1, ${t.owner.json(value)}, ${effectiveFrom}, 'seed', 'initial default')`;
  }
}

describe("resolveConfig", () => {
  it("returns every kind with its version", async () => {
    await seedAll();
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('fee_schedule', 2, '{"cashoutFeeBps": 100}', '2026-11-01', 'ada', 'launch fee')`;
    const c = await resolveConfig(t.uow, new FixedClock(NOW));
    expect(c.fee).toEqual({ version: 2, value: { cashoutFeeBps: 100 } });
    expect(c.limits.version).toBe(1);
    expect(c.limits.value.tiers["2"]).toEqual({ dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" });
    expect(c.risk.value.quoteTtlSeconds).toBe(60);
    expect(c.flags).toEqual({ version: 1, value: { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true } });
  });

  it("throws ConfigMissingError when a kind has nothing in effect yet", async () => {
    await seedAll("2027-01-01");
    await expect(resolveConfig(t.uow, new FixedClock(NOW))).rejects.toBeInstanceOf(ConfigMissingError);
  });

  it("refuses a config where the minimum cash-out exceeds tier 1's per-transaction limit", async () => {
    await seedAll();
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('risk_settings', 2, '{"driftToleranceBps": 50, "quoteTtlSeconds": 60, "depositGraceSeconds": 1800, "fundingStaleSeconds": 120, "slowNoticeSeconds": 120, "minCashoutUsd": "250.00", "sendFeeBufferBps": 15000, "sendFeeMinUsd": "0.10", "minSendUsd": "1.00", "sendStaleSeconds": 120, "sendResolveSeconds": 86400, "withdrawCoolingOffSeconds": 86400, "recoveryHoldSeconds": 86400, "recoveryAttemptSeconds": 1800, "notMeTokenTtlSeconds": 2592000, "bvnMinConfidence": 90, "sanctionsMinAddresses": 1000, "sanctionsMaxDropPct": 20}', '2026-11-01', 'ada', 'oops')`;
    await expect(resolveConfig(t.uow, new FixedClock(NOW))).rejects.toThrow(/minCashoutUsd exceeds tier 1 perTxUsd/);
  });
});
