import { readFile } from "node:fs/promises";
import { CONFIG_SHAPES } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();

const V1_RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00" };
const V1_FLAGS = { payoutsPaused: false, offrampFromAccount: false };

async function put(kind: string, version: number, value: object, effectiveFrom: string) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, ${effectiveFrom}, 'test', 'setup')`;
}
const runMigration = async () => t.owner.unsafe(await readFile(new URL("../migrations/0020_config_people.sql", import.meta.url), "utf8"));
const latest = async (kind: string) =>
  (await t.owner<{ version: number; value: Record<string, unknown>; actor: string; reason: string; effective_from: Date }[]>`
    select version, value, actor, reason, effective_from from config_versions where kind = ${kind} order by version desc limit 1`)[0];

describe("migration 0020", () => {
  it("keeps an owner-set driftToleranceBps and adds the new keys", async () => {
    await put("risk_settings", 1, V1_RISK, "1970-01-01");
    await put("risk_settings", 2, { ...V1_RISK, driftToleranceBps: 75 }, "2026-01-01");
    await put("feature_flags", 1, V1_FLAGS, "1970-01-01");
    await put("feature_flags", 2, { ...V1_FLAGS, payoutsPaused: true }, "2026-01-01");
    await runMigration();

    const risk = await latest("risk_settings");
    expect(risk).toMatchObject({ version: 3, actor: "migration", reason: "phase 4 settings" });
    expect(risk?.value).toMatchObject({ driftToleranceBps: 75, sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400 });
    // Phase 4 keys only: the phase 5 keys arrive with migrations 0026, 0028 and 0029.
    expect(CONFIG_SHAPES.risk_settings.safeParse({ ...risk?.value, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }).success).toBe(true);

    const flags = await latest("feature_flags");
    expect(flags).toMatchObject({ version: 3, actor: "migration" });
    expect(flags?.value).toMatchObject({ payoutsPaused: true, sendsPaused: false, withdrawalsEnabled: false });
    expect(CONFIG_SHAPES.feature_flags.safeParse({ ...flags?.value, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }).success).toBe(true);
  });

  it("never schedules the new version before the latest one", async () => {
    await put("risk_settings", 1, V1_RISK, "1970-01-01");
    await put("risk_settings", 2, V1_RISK, "2999-01-01");
    await put("feature_flags", 1, V1_FLAGS, "1970-01-01");
    await runMigration();
    expect((await latest("risk_settings"))?.effective_from.toISOString()).toBe("2999-01-01T00:00:00.000Z");
  });

  it("widens the step-up purposes", async () => {
    await put("risk_settings", 1, V1_RISK, "1970-01-01");
    await put("feature_flags", 1, V1_FLAGS, "1970-01-01");
    await runMigration();
    const [c] = await t.owner<{ def: string }[]>`
      select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'step_up_codes'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%purpose%'`;
    for (const p of ["cash_out", "send", "withdraw", "add_withdraw_address"]) expect(c?.def).toContain(`'${p}'`);
  });
});
