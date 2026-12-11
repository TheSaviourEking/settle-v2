import { ConfigMissingError, type ConfigKind } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { createDb } from "../db.js";
import { createConfigRepo } from "./configRepo.js";
import { useTestDb } from "../test/harness.js";

const t = useTestDb();
const at = (iso: string) => new Date(iso);
const NOW = at("2026-11-19T10:00:00Z");

// Truncation between tests removes the seed rows: re-seed through the migration's own values.
async function seed() {
  const kinds = [
    ["fee_schedule", { cashoutFeeBps: 80 }],
    ["limit_tiers", { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } }],
    ["risk_settings", { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }],
    ["feature_flags", { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }],
  ] as const;
  for (const [kind, value] of kinds) {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values (${kind}, 1, ${t.owner.json(value)}, '1970-01-01', 'seed', 'initial default')`;
  }
}

async function asOwner<T>(fn: (r: ReturnType<typeof createConfigRepo>) => Promise<T>): Promise<T> {
  const db = createDb(t.ownerUrl, { max: 1 });
  try {
    return await db.transaction((tx) => fn(createConfigRepo(tx)));
  } finally {
    await db.$client.end();
  }
}

describe("configRepo", () => {
  it("effective picks the highest version already in effect", async () => {
    await seed();
    const meta = { actor: "ada", reason: "test", now: NOW };
    await asOwner(async (r) => {
      await r.insert("fee_schedule", { cashoutFeeBps: 90 }, { ...meta, effectiveFrom: at("2026-11-01T00:00:00Z") });
      await r.insert("fee_schedule", { cashoutFeeBps: 100 }, { ...meta, effectiveFrom: at("2026-12-01T00:00:00Z") });
    });
    expect(await t.uow.run((r) => r.config.effective("fee_schedule", NOW))).toEqual({ version: 2, value: { cashoutFeeBps: 90 } });
    expect(await t.uow.run((r) => r.config.effective("fee_schedule", at("2026-12-01T00:00:00Z")))).toEqual({ version: 3, value: { cashoutFeeBps: 100 } });
    expect((await t.uow.run((r) => r.config.effective("fee_schedule", at("2026-10-01T00:00:00Z")))).version).toBe(1);
  });

  it("atVersion reads one exact version, whatever is in effect now, and throws ConfigMissingError if it does not exist", async () => {
    await seed();
    await asOwner((r) => r.insert("fee_schedule", { cashoutFeeBps: 200 }, { actor: "ada", reason: "test", now: NOW, effectiveFrom: at("2026-11-01T00:00:00Z") }));
    expect(await t.uow.run((r) => r.config.atVersion("fee_schedule", 1))).toEqual({ version: 1, value: { cashoutFeeBps: 80 } });
    expect(await t.uow.run((r) => r.config.atVersion("fee_schedule", 2))).toEqual({ version: 2, value: { cashoutFeeBps: 200 } });
    await expect(t.uow.run((r) => r.config.atVersion("fee_schedule", 3))).rejects.toBeInstanceOf(ConfigMissingError);
    await expect(t.uow.run((r) => r.config.atVersion("limit_tiers", 2))).rejects.toBeInstanceOf(ConfigMissingError);
  });

  it("history lists versions newest first with who, why and when, up to the limit", async () => {
    await seed();
    await asOwner(async (r) => {
      await r.insert("fee_schedule", { cashoutFeeBps: 90 }, { actor: "ada", reason: "raise", now: NOW, effectiveFrom: at("2026-11-01T00:00:00Z") });
      await r.insert("fee_schedule", { cashoutFeeBps: 100 }, { actor: "bo", reason: "later", now: NOW, effectiveFrom: at("2026-12-01T00:00:00Z") });
    });
    const h = await t.adminUow.run((r) => r.config.history("fee_schedule", 2));
    expect(h).toEqual([
      { version: 3, value: { cashoutFeeBps: 100 }, effectiveFrom: at("2026-12-01T00:00:00Z"), actor: "bo", reason: "later", createdAt: NOW },
      { version: 2, value: { cashoutFeeBps: 90 }, effectiveFrom: at("2026-11-01T00:00:00Z"), actor: "ada", reason: "raise", createdAt: NOW },
    ]);
    expect(await t.adminUow.run((r) => r.config.history("limit_tiers", 10))).toHaveLength(1);
  });

  it("pendingScheduled is the highest version when it is still in the future, else null", async () => {
    await seed();
    expect(await t.adminUow.run((r) => r.config.pendingScheduled("fee_schedule", NOW))).toBeNull();
    await asOwner((r) => r.insert("fee_schedule", { cashoutFeeBps: 100 }, { actor: "ada", reason: "x", now: NOW, effectiveFrom: at("2026-12-01T00:00:00Z") }));
    expect(await t.adminUow.run((r) => r.config.pendingScheduled("fee_schedule", NOW))).toEqual({ version: 2, effectiveFrom: at("2026-12-01T00:00:00Z") });
    // Once its time comes it is no longer pending.
    expect(await t.adminUow.run((r) => r.config.pendingScheduled("fee_schedule", at("2026-12-01T00:00:00Z")))).toBeNull();
    // A later version effective now supersedes it: it is no longer the highest, so nothing is pending.
    await asOwner((r) => r.insert("fee_schedule", { cashoutFeeBps: 90 }, { actor: "ada", reason: "x", now: NOW, effectiveFrom: NOW }));
    expect(await t.adminUow.run((r) => r.config.pendingScheduled("fee_schedule", NOW))).toBeNull();
    expect(await t.adminUow.run((r) => r.config.pendingScheduled("limit_tiers", NOW))).toBeNull();
  });

  it("rejects a value with an unknown key", async () => {
    await seed();
    const bad = { cashoutFeeBps: 80, extra: 1 } as never;
    await expect(asOwner((r) => r.insert("fee_schedule", bad, { effectiveFrom: NOW, actor: "ada", reason: "x", now: NOW }))).rejects.toThrow();
    const rows = await t.owner<{ n: number }[]>`select count(*)::int as n from config_versions where kind = 'fee_schedule'`;
    expect(rows[0]?.n).toBe(1);
  });

  it("throws ConfigMissingError when nothing is in effect", async () => {
    await expect(t.uow.run((r) => r.config.effective("feature_flags", NOW))).rejects.toBeInstanceOf(ConfigMissingError);
  });

  it("app role cannot insert or update config_versions, and nobody can update or delete", async () => {
    await seed();
    await expect(
      t.db.$client`insert into config_versions (kind, version, value, effective_from, actor, reason) values ('fee_schedule', 9, '{"cashoutFeeBps":1}', now(), 'x', 'x')`,
    ).rejects.toMatchObject({ code: "42501" });
    await expect(t.db.$client`update config_versions set actor = 'x'`).rejects.toMatchObject({ code: "42501" });
    await expect(t.owner`update config_versions set actor = 'x'`).rejects.toMatchObject({ code: "42501" });
    await expect(t.owner`delete from config_versions`).rejects.toMatchObject({ code: "42501" });
  });

  it("seeds version 1 of every kind with the launch defaults", async () => {
    // The harness truncates every table before each test, seed rows included: re-run the migration's own INSERT.
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const sql = readFileSync(fileURLToPath(new URL("../../migrations/0014_config.sql", import.meta.url)), "utf8");
    await t.owner.unsafe(sql.slice(sql.indexOf("INSERT INTO config_versions")));
    // Migration 0020 then adds version 2 of risk_settings and feature_flags (the phase 4 keys), and 0026 version 3 of those
    // and version 2 of limit_tiers (the phase 5 keys).
    await t.owner.unsafe(readFileSync(fileURLToPath(new URL("../../migrations/0020_config_people.sql", import.meta.url)), "utf8").replace(/ALTER TABLE[\s\S]*$/, ""));
    await t.owner.unsafe(readFileSync(fileURLToPath(new URL("../../migrations/0026_config_compliance.sql", import.meta.url)), "utf8"));
    // And 0028 version 4 of risk_settings and feature_flags (bvnMinConfidence, tier2RequiresBvn); its DDL is idempotent.
    await t.owner.unsafe(readFileSync(fileURLToPath(new URL("../../migrations/0028_tier2_nin_bvn.sql", import.meta.url)), "utf8"));
    // And 0029 version 5 of risk_settings (the sanctions list guards): its config part only, as for 0014.
    const sanctions = readFileSync(fileURLToPath(new URL("../../migrations/0029_sanctions_list.sql", import.meta.url)), "utf8");
    await t.owner.unsafe(sanctions.slice(sanctions.indexOf("INSERT INTO config_versions")));
    // And 0035 version 6 of risk_settings (the reconciliation and adjustment settings): its config part only.
    const recon = readFileSync(fileURLToPath(new URL("../../migrations/0035_config_recon.sql", import.meta.url)), "utf8");
    await t.owner.unsafe(recon.slice(recon.indexOf("INSERT INTO config_versions")));
    // The migrations take effect at their run time, in database time: read a second later by the same clock, never the
    // host's (the database's clock can run ahead of it).
    const [clock] = await t.owner<{ at: Date }[]>`select now() + interval '1 second' as at`;
    if (!clock) throw new Error("no database time");
    const effective = <K extends ConfigKind>(k: K) => t.uow.run((r) => r.config.effective(k, clock.at));
    expect(await effective("fee_schedule")).toEqual({ version: 1, value: { cashoutFeeBps: 80 } });
    expect((await effective("limit_tiers")).value).toEqual({
      tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } },
    });
    expect((await effective("risk_settings")).version).toBe(6);
    expect((await effective("feature_flags")).version).toBe(4);
    expect((await effective("risk_settings")).value).toEqual({ driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20, reconInfoBelowUsd: "1.00", reconStuckSeconds: 1800, reconPayoutFeeAllowanceUsd: "0.50", adjustmentOwnerAboveUsd: "100.00", adjustmentMaxUsd: "10000.00" });
    expect((await effective("feature_flags")).value).toEqual({ payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true });
  });
});
