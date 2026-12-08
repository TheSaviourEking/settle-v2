import { readFile } from "node:fs/promises";
import { CONFIG_SHAPES, newId } from "@settle/contracts";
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
    // The sanctions list settings arrive with migration 0029.
    expect(CONFIG_SHAPES.risk_settings.safeParse({ ...risk?.value, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }).success).toBe(true);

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

describe("migration 0028 on data written before it", () => {
  const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
  const BOB = "0192f0a0-0000-7000-8000-0000000000b2";
  const users = () => t.owner`insert into users (id, username, display_name, tier) values (${ADA}, 'ada', 'Ada', 1), (${BOB}, 'bob', 'Bob', 1)`;
  /** A check row as the owner writes it, without the 0028 columns. Numbers are opaque test strings. */
  const check = async (o: { userId: string | null; purpose: string; kind: string; status?: string; pair?: string | null }) => {
    const id = newId();
    const number = o.kind === "document" ? null : `sealed-${id}`;
    const status = o.status ?? "mismatch";
    const decided = ["pending", "screen_review", "review"].includes(status) ? null : new Date();
    if (o.pair === undefined) {
      await t.owner`insert into identity_checks (id, user_id, purpose, kind, number_sealed, number_bidx, status, decided_at)
        values (${id}, ${o.userId}, ${o.purpose}, ${o.kind}, ${number}, ${number}, ${status}, ${decided})`;
    } else {
      await t.owner`insert into identity_checks (id, user_id, purpose, kind, number_sealed, number_bidx, status, decided_at, pair_check_id)
        values (${id}, ${o.userId}, ${o.purpose}, ${o.kind}, ${number}, ${number}, ${status}, ${decided}, ${o.pair})`;
    }
    return id;
  };

  it("runs over open cases of every 0027 kind and legacy checks, and leaves their new columns null", async () => {
    await users();
    for (const kind of ["person_screen", "document_review", "receive_over_threshold", "not_me"]) {
      await t.owner`insert into compliance_cases (id, user_id, kind, subject_id, opened_at) values (${newId()}, ${ADA}, ${kind}, ${newId()}, now())`;
    }
    await check({ userId: ADA, purpose: "tier2", kind: "bvn", status: "screen_review" });
    await check({ userId: ADA, purpose: "tier2", kind: "nin", status: "matched" });
    await check({ userId: ADA, purpose: "tier3", kind: "document", status: "pending" });
    await check({ userId: null, purpose: "recovery", kind: "nin", status: "not_found" });
    await runMigration();
    const rows = await t.owner<{ pair_check_id: string | null; confirm_verdict: string | null }[]>`select pair_check_id, confirm_verdict from identity_checks`;
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.pair_check_id === null && r.confirm_verdict === null)).toBe(true);
    expect(await t.owner`select kind from compliance_cases where status = 'open' order by kind`).toEqual([
      { kind: "document_review" },
      { kind: "not_me" },
      { kind: "person_screen" },
      { kind: "receive_over_threshold" },
    ]);
  });

  it("a BVN row pairs only with a tier2 NIN row of the same user", async () => {
    await users();
    const bobsNin = await check({ userId: BOB, purpose: "tier2", kind: "nin" });
    const adasBvn = await check({ userId: ADA, purpose: "tier2", kind: "bvn" });
    const adasRecoveryNin = await check({ userId: ADA, purpose: "recovery", kind: "nin" });
    const fail = (p: Promise<unknown>) => p.then(() => "inserted", (e: { message?: string }) => e.message ?? "failed");
    // Another user's NIN row, a BVN row, and a NIN row that is not a Tier 2 check: all refused.
    for (const target of [bobsNin, adasBvn, adasRecoveryNin]) {
      expect(await fail(check({ userId: ADA, purpose: "tier2", kind: "bvn", pair: target }))).toMatch(/pair_check_id must name a tier2 NIN check of the same user/);
    }
    // Ada's own Tier 2 NIN row: allowed.
    const adasNin = await check({ userId: ADA, purpose: "tier2", kind: "nin" });
    expect(await fail(check({ userId: ADA, purpose: "tier2", kind: "bvn", pair: adasNin }))).toBe("inserted");
  });
});
