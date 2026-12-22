import { readFile } from "node:fs/promises";
import { CONFIG_SHAPES } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();

const RISK = {
  driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00",
  sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400,
  recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20,
};

async function put(version: number, value: object, effectiveFrom: string) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values ('risk_settings', ${version}, ${t.owner.json(value as never)}, ${effectiveFrom}, 'test', 'setup')`;
}
/** The migration's config part: the test database already ran every migration. */
const runMigration = async () => {
  const sql = await readFile(new URL("../migrations/0035_config_recon.sql", import.meta.url), "utf8");
  await t.owner.unsafe(sql.slice(sql.indexOf("INSERT INTO config_versions")));
};
const latest = async () =>
  (await t.owner<{ version: number; value: Record<string, unknown>; actor: string; reason: string; effective_from: Date }[]>`
    select version, value, actor, reason, effective_from from config_versions where kind = 'risk_settings' order by version desc limit 1`)[0];

describe("migration 0035", () => {
  it("the migration copies owner-set values and adds the recon keys", async () => {
    await put(1, RISK, "1970-01-01");
    await put(2, { ...RISK, driftToleranceBps: 75, adjustmentMaxUsd: "500.00" }, "2999-01-01");
    await runMigration();
    const risk = await latest();
    expect(risk).toMatchObject({ version: 3, actor: "migration", reason: "phase 6 reconciliation settings" });
    expect(risk?.value).toMatchObject({
      driftToleranceBps: 75, reconInfoBelowUsd: "1.00", reconStuckSeconds: 1800, reconPayoutFeeAllowanceUsd: "0.50",
      adjustmentOwnerAboveUsd: "100.00", adjustmentMaxUsd: "500.00",
    });
    expect(CONFIG_SHAPES.risk_settings.safeParse(risk?.value).success).toBe(true);
    expect(risk?.effective_from.toISOString()).toBe("2999-01-01T00:00:00.000Z");
  });

  it("ledger_accounts accepts settle_suspense and settle_losses", async () => {
    await t.owner`insert into ledger_accounts (key, kind, normal_side) values ('settle:suspense', 'settle_suspense', 'credit'), ('settle:losses', 'settle_losses', 'debit')`;
    const rows = await t.owner<{ key: string }[]>`select key from ledger_accounts where kind in ('settle_suspense', 'settle_losses') order by key`;
    expect(rows.map((r) => r.key)).toEqual(["settle:losses", "settle:suspense"]);
    await expect(t.owner`insert into ledger_accounts (key, kind, normal_side) values ('x', 'bogus', 'debit')`).rejects.toThrow(/ledger_accounts_kind_check/);
  });
});
