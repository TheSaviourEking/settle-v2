import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { describe, expect, it } from "vitest";
import { withFlagOverlay } from "./overlay.js";
import { resolveConfig } from "./resolve.js";

const t = useTestDb();
const clock = new FixedClock(new Date("2026-11-19T10:00:00Z"));

async function seedAll() {
  const rows = [
    ["fee_schedule", { cashoutFeeBps: 80 }],
    ["limit_tiers", { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } }],
    ["risk_settings", { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }],
    ["feature_flags", { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }],
  ] as const;
  for (const [kind, value] of rows) {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values (${kind}, 1, ${t.owner.json(value)}, '1970-01-01', 'seed', 'initial default')`;
  }
}

describe("withFlagOverlay", () => {
  it("lays the overlay over the stored flags, keeps the stored version, and touches no other kind", async () => {
    await seedAll();
    const uow = withFlagOverlay(t.uow, { flags: async () => ({ payoutsPaused: true }) });
    const c = await resolveConfig(uow, clock);
    expect(c.flags).toEqual({ version: 1, value: { payoutsPaused: true, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true } });
    expect(c.fee).toEqual({ version: 1, value: { cashoutFeeBps: 80 } });
    // Reads that bypass resolveConfig (confirm, the worker) see it too.
    expect((await uow.run((r) => r.config.effective("feature_flags", clock.now()))).value.payoutsPaused).toBe(true);
    // The unwrapped unit of work is unaffected.
    expect((await resolveConfig(t.uow, clock)).flags.value.payoutsPaused).toBe(false);
  });

  it("an empty overlay changes nothing, and the overlay never writes config_versions", async () => {
    await seedAll();
    const uow = withFlagOverlay(t.uow, { flags: async () => ({}) });
    expect((await resolveConfig(uow, clock)).flags.value).toEqual({ payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true });
    await resolveConfig(withFlagOverlay(t.uow, { flags: async () => ({ payoutsPaused: true }) }), clock);
    expect(await t.owner`select 1 from config_versions where kind = 'feature_flags'`).toHaveLength(1);
  });
});
