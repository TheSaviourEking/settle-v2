import { readFile } from "node:fs/promises";
import { CONFIG_SHAPES } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { useTestDb } from "./test/harness.js";

const t = useTestDb();

const RISK = {
  driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00",
  sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400,
  recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90,
};

async function put(kind: string, version: number, value: object, effectiveFrom: string) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, ${effectiveFrom}, 'test', 'setup')`;
}
/** The migration's config part: the test database already ran every migration, and the tables are created once. */
const runMigration = async () => {
  const sql = await readFile(new URL("../migrations/0029_sanctions_list.sql", import.meta.url), "utf8");
  await t.owner.unsafe(sql.slice(sql.indexOf("INSERT INTO config_versions")));
};
const latest = async (kind: string) =>
  (await t.owner<{ version: number; value: Record<string, unknown>; actor: string; effective_from: Date }[]>`
    select version, value, actor, effective_from from config_versions where kind = ${kind} order by version desc limit 1`)[0];

describe("migration 0029", () => {
  it("the migration adds sanctionsMinAddresses and sanctionsMaxDropPct and keeps owner-set values", async () => {
    await put("risk_settings", 1, RISK, "1970-01-01");
    await put("risk_settings", 2, { ...RISK, driftToleranceBps: 75, bvnMinConfidence: 80 }, "2999-01-01");
    await runMigration();

    const risk = await latest("risk_settings");
    expect(risk).toMatchObject({ version: 3, actor: "migration" });
    expect(risk?.value).toMatchObject({ driftToleranceBps: 75, bvnMinConfidence: 80, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 });
    expect(CONFIG_SHAPES.risk_settings.safeParse(risk?.value).success).toBe(true);
    // Never scheduled before the latest version.
    expect(risk?.effective_from.toISOString()).toBe("2999-01-01T00:00:00.000Z");
  });

  it("keeps a value the owner already set for the new keys", async () => {
    await put("risk_settings", 1, { ...RISK, sanctionsMinAddresses: 900, sanctionsMaxDropPct: 50 }, "1970-01-01");
    await runMigration();
    expect((await latest("risk_settings"))?.value).toMatchObject({ sanctionsMinAddresses: 900, sanctionsMaxDropPct: 50 });
  });

  it("creates the list tables empty, with the app role's grants only", async () => {
    expect(await t.owner`select count(*)::int as n from sanctioned_addresses`).toEqual([{ n: 0 }]);
    expect(await t.owner`select count(*)::int as n from sanctions_list_state`).toEqual([{ n: 0 }]);
    const grants = await t.owner<{ table_name: string; privilege_type: string }[]>`
      select table_name, privilege_type from information_schema.role_table_grants
      where grantee = 'settle_app' and table_name in ('sanctioned_addresses', 'sanctions_list_state') order by table_name, privilege_type`;
    expect(grants.map((g) => `${g.table_name}:${g.privilege_type}`)).toEqual([
      "sanctioned_addresses:DELETE",
      "sanctioned_addresses:INSERT",
      "sanctioned_addresses:SELECT",
      "sanctions_list_state:INSERT",
      "sanctions_list_state:SELECT",
    ]);
    const cols = await t.owner<{ column_name: string }[]>`
      select column_name from information_schema.column_privileges
      where grantee = 'settle_app' and table_name = 'sanctions_list_state' and privilege_type = 'UPDATE' order by column_name`;
    expect(cols.map((c) => c.column_name)).toEqual(["address_count", "checked_at", "digest", "evm_count", "last_modified", "loaded_at", "publish_date"]);
  });
});
