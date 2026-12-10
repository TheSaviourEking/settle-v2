import { CONFIG_KINDS, CONFIG_SHAPES } from "@settle/contracts";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "./db.js";
import { migrate } from "./migrate.js";
import { createConfigRepo } from "./repos/configRepo.js";
import { ADMIN_LOGIN_PASSWORD, ADMIN_URL, APP_PASSWORD, testDbNames, urlFor } from "./test/config.js";

/**
 * Every stored config version must stay readable: a payout, send or quote names the version it was made under, and
 * the worker and the receipt pages read that version back (`atVersion`) long after later migrations added keys. The
 * harness's databases are truncated between tests, so this one is migrated from nothing on its own database, which
 * the run's teardown drops with the rest (its name carries the run's prefix).
 */
const { worker } = testDbNames();
const NAME = `${worker}_cfghist`.slice(0, 63);
let db: Db;

beforeAll(async () => {
  if (NAME === worker) throw new Error("the history database would reuse the worker database's name");
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`drop database if exists ${NAME} with (force)`);
    await admin.unsafe(`create database ${NAME}`);
  } finally {
    await admin.end();
  }
  await migrate(urlFor(NAME), { appPassword: APP_PASSWORD, adminPassword: ADMIN_LOGIN_PASSWORD, rotatePassword: false });
  db = createDb(urlFor(NAME), { max: 1 });
}, 120_000);

afterAll(async () => {
  await db?.$client.end();
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`drop database if exists ${NAME} with (force)`);
  } finally {
    await admin.end();
  }
});

describe("config history after every migration", () => {
  it("atVersion parses every stored version of every kind", async () => {
    const rows = await db.$client<{ kind: string; version: number }[]>`select kind, version from config_versions order by kind, version`;
    // The seed (0014) and every migration that added keys since: there is history to read.
    expect(rows.filter((r) => r.kind === "risk_settings").length).toBeGreaterThanOrEqual(5);
    expect(rows.filter((r) => r.kind === "limit_tiers").length).toBeGreaterThanOrEqual(2);
    for (const kind of CONFIG_KINDS) {
      const versions = rows.filter((r) => r.kind === kind).map((r) => r.version);
      expect(versions.length).toBeGreaterThan(0);
      for (const v of versions) {
        const read = await db.transaction((tx) => createConfigRepo(tx).atVersion(kind, v));
        expect(read.version).toBe(v);
        // What comes back is a whole value of today's shape.
        expect(CONFIG_SHAPES[kind].safeParse(read.value).success).toBe(true);
      }
    }
  });

  it("reads a key a version predates as the default its migration seeded, and a stored key as stored", async () => {
    const [first] = await db.$client<{ value: Record<string, unknown> }[]>`select value from config_versions where kind = 'risk_settings' and version = 1`;
    expect(first?.value).not.toHaveProperty("recoveryHoldSeconds");
    const risk = await db.transaction((tx) => createConfigRepo(tx).atVersion("risk_settings", 1));
    expect(risk.value).toMatchObject({ driftToleranceBps: 50, slowNoticeSeconds: 120, minSendUsd: "1.00", recoveryHoldSeconds: 86_400, bvnMinConfidence: 90, sanctionsMinAddresses: 1_000 });
    const limits = await db.transaction((tx) => createConfigRepo(tx).atVersion("limit_tiers", 1));
    expect(limits.value.tiers["1"]).toEqual({ dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" });
    expect(limits.value.tiers["3"].inDailyUsd).toBe("50000.00");
  });

  it("still refuses a stored value with an unknown key, and the version in effect must be whole", async () => {
    await db.$client`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('fee_schedule', 1000, ${JSON.stringify({ cashoutFeeBps: 80, typo: 1 })}::jsonb, '2999-01-01', 'test', 'bad key')`;
    await expect(db.transaction((tx) => createConfigRepo(tx).atVersion("fee_schedule", 1000))).rejects.toThrow();
    await db.$client`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('risk_settings', 1000, ${JSON.stringify({ driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00" })}::jsonb, '2000-01-01', 'test', 'missing keys')`;
    await expect(db.transaction((tx) => createConfigRepo(tx).effective("risk_settings", new Date()))).rejects.toThrow();
    // Read back by its version, the same value has every added key.
    expect((await db.transaction((tx) => createConfigRepo(tx).atVersion("risk_settings", 1000))).value.recoveryHoldSeconds).toBe(86_400);
  });
});
