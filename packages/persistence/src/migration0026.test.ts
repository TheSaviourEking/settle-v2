import { readFile } from "node:fs/promises";
import { CONFIG_SHAPES } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();

const RISK = {
  driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00",
  sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400,
};
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false };
const tier = (dailyUsd: string, perTxUsd = dailyUsd) => ({ dailyUsd, perTxUsd });
const LIMITS = { tiers: { "1": tier("200.00"), "2": tier("2000.00"), "3": tier("10000.00") } };

async function put(kind: string, version: number, value: object, effectiveFrom: string) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, ${effectiveFrom}, 'test', 'setup')`;
}
const runMigration = async () => t.owner.unsafe(await readFile(new URL("../migrations/0026_config_compliance.sql", import.meta.url), "utf8"));
const latest = async (kind: string) =>
  (await t.owner<{ version: number; value: Record<string, unknown>; actor: string; reason: string; effective_from: Date }[]>`
    select version, value, actor, reason, effective_from from config_versions where kind = ${kind} order by version desc limit 1`)[0];

async function seedAll(over: { risk?: object; flags?: object; limits?: object; limitsFrom?: string } = {}) {
  await put("risk_settings", 1, RISK, "1970-01-01");
  await put("risk_settings", 2, { ...RISK, ...over.risk }, "2026-01-01");
  await put("feature_flags", 1, FLAGS, "1970-01-01");
  await put("feature_flags", 2, { ...FLAGS, ...over.flags }, "2026-01-01");
  await put("limit_tiers", 1, LIMITS, "1970-01-01");
  if (over.limits) await put("limit_tiers", 2, over.limits, over.limitsFrom ?? "2026-01-01");
}

describe("migration 0026", () => {
  it("the migration copies owner-set values and adds the new keys", async () => {
    await seedAll({
      risk: { driftToleranceBps: 75, withdrawCoolingOffSeconds: 3600 },
      flags: { payoutsPaused: true, withdrawalsEnabled: true },
      limits: { tiers: { "1": tier("300.00", "250.00"), "2": tier("2500.00"), "3": tier("12000.00") } },
    });
    await runMigration();

    const risk = await latest("risk_settings");
    expect(risk).toMatchObject({ version: 3, actor: "migration" });
    expect(risk?.value).toMatchObject({ driftToleranceBps: 75, withdrawCoolingOffSeconds: 3600, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000 });
    // bvnMinConfidence arrives with migration 0028, and the sanctions list settings with 0029.
    expect(CONFIG_SHAPES.risk_settings.safeParse({ ...risk?.value, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }).success).toBe(true);

    const flags = await latest("feature_flags");
    expect(flags).toMatchObject({ version: 3, actor: "migration" });
    expect(flags?.value).toMatchObject({ payoutsPaused: true, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true });
    // tier2RequiresBvn arrives with migration 0028.
    expect(CONFIG_SHAPES.feature_flags.safeParse({ ...flags?.value, tier2RequiresBvn: true }).success).toBe(true);

    const limits = await latest("limit_tiers");
    expect(limits).toMatchObject({ version: 3, actor: "migration" });
    expect(limits?.value).toEqual({
      tiers: {
        "1": { dailyUsd: "300.00", perTxUsd: "250.00", inDailyUsd: "1000.00" },
        "2": { dailyUsd: "2500.00", perTxUsd: "2500.00", inDailyUsd: "10000.00" },
        "3": { dailyUsd: "12000.00", perTxUsd: "12000.00", inDailyUsd: "50000.00" },
      },
    });
    expect(CONFIG_SHAPES.limit_tiers.safeParse(limits?.value).success).toBe(true);
  });

  it("works on the seeded first versions alone", async () => {
    await put("risk_settings", 1, RISK, "1970-01-01");
    await put("feature_flags", 1, FLAGS, "1970-01-01");
    await put("limit_tiers", 1, LIMITS, "1970-01-01");
    await runMigration();
    for (const [kind, version] of [["risk_settings", 2], ["feature_flags", 2], ["limit_tiers", 2]] as const) {
      expect((await latest(kind))?.version).toBe(version);
    }
  });

  it("never schedules a new version before the latest one", async () => {
    await seedAll({ limits: LIMITS, limitsFrom: "2999-01-01" });
    await runMigration();
    expect((await latest("limit_tiers"))?.effective_from.toISOString()).toBe("2999-01-01T00:00:00.000Z");
  });
});
