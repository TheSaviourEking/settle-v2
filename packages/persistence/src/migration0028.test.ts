import { readFile } from "node:fs/promises";
import { CONFIG_SHAPES } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();

const RISK = {
  driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00",
  sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400,
  recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000,
};
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true };

async function put(kind: string, version: number, value: object, effectiveFrom: string) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, ${effectiveFrom}, 'test', 'setup')`;
}
const runMigration = async () => t.owner.unsafe(await readFile(new URL("../migrations/0028_tier2_nin_bvn.sql", import.meta.url), "utf8"));
const latest = async (kind: string) =>
  (await t.owner<{ version: number; value: Record<string, unknown>; actor: string; effective_from: Date }[]>`
    select version, value, actor, effective_from from config_versions where kind = ${kind} order by version desc limit 1`)[0];

describe("migration 0028", () => {
  it("the migration adds tier2RequiresBvn and bvnMinConfidence and keeps owner-set values", async () => {
    await put("risk_settings", 1, RISK, "1970-01-01");
    await put("risk_settings", 2, { ...RISK, driftToleranceBps: 75, recoveryHoldSeconds: 3600 }, "2026-01-01");
    await put("feature_flags", 1, FLAGS, "1970-01-01");
    await put("feature_flags", 2, { ...FLAGS, tier3Enabled: true, recoveryEnabled: false }, "2999-01-01");
    // The test database already ran every migration; the file is written to run again safely.
    await runMigration();

    const risk = await latest("risk_settings");
    expect(risk).toMatchObject({ version: 3, actor: "migration" });
    expect(risk?.value).toMatchObject({ driftToleranceBps: 75, recoveryHoldSeconds: 3600, bvnMinConfidence: 90 });
    expect(CONFIG_SHAPES.risk_settings.safeParse(risk?.value).success).toBe(true);

    const flags = await latest("feature_flags");
    expect(flags).toMatchObject({ version: 3, actor: "migration" });
    expect(flags?.value).toMatchObject({ tier3Enabled: true, recoveryEnabled: false, tier2RequiresBvn: true });
    expect(CONFIG_SHAPES.feature_flags.safeParse(flags?.value).success).toBe(true);
    // Never scheduled before the latest version.
    expect(flags?.effective_from.toISOString()).toBe("2999-01-01T00:00:00.000Z");
  });

  it("keeps a value the owner already set for the new keys", async () => {
    await put("risk_settings", 1, { ...RISK, bvnMinConfidence: 80 }, "1970-01-01");
    await put("feature_flags", 1, { ...FLAGS, tier2RequiresBvn: false }, "1970-01-01");
    await runMigration();
    expect((await latest("risk_settings"))?.value).toMatchObject({ bvnMinConfidence: 80 });
    expect((await latest("feature_flags"))?.value).toMatchObject({ tier2RequiresBvn: false });
  });
});
