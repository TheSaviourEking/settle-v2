import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useTestDb } from "@settle/persistence/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runSet, runShow, type CliIo } from "./cli.js";

const t = useTestDb();
const NOW = new Date("2026-11-19T10:00:00Z");
let dir: string;
let out: string[];
let err: string[];

const io = (): CliIo => ({
  out: (l) => out.push(l),
  err: (l) => err.push(l),
  env: { DATABASE_URL: t.ownerUrl },
  now: () => NOW,
  cwd: dir,
});

async function seed() {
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
const count = async () => (await t.owner<{ n: number }[]>`select count(*)::int as n from config_versions`)[0]?.n;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "settle-config-"));
  await writeFile(join(dir, "fee.json"), JSON.stringify({ cashoutFeeBps: 100 }));
  await writeFile(join(dir, "badkey.json"), JSON.stringify({ cashoutFeeBps: 100, extra: true }));
  await writeFile(join(dir, "broken.json"), "{ not json");
});
afterAll(() => rm(dir, { recursive: true, force: true }));
beforeEach(async () => {
  out = [];
  err = [];
  await seed();
});

describe("config:set", () => {
  it("inserts the next version and prints old → new", async () => {
    const code = await runSet(["fee_schedule", "fee.json", "--actor", "ada", "--reason", "launch fee"], io());
    expect(code).toBe(0);
    expect(out.join("\n")).toContain('fee_schedule v1 {"cashoutFeeBps":80} → v2 {"cashoutFeeBps":100}');
    const [row] = await t.owner`select version, actor, reason, value, effective_from from config_versions where kind = 'fee_schedule' and version = 2`;
    expect(row).toMatchObject({ version: 2, actor: "ada", reason: "launch fee", value: { cashoutFeeBps: 100 } });
    expect(row?.effective_from).toEqual(NOW);
  });

  it("goes through setConfig: the change is audited, and a kind with a scheduled change refuses another", async () => {
    expect(await runSet(["fee_schedule", "fee.json", "--actor", "ada", "--reason", "launch fee", "--effective-from", "2026-12-01T00:00:00Z"], io())).toBe(0);
    const [audit] = await t.owner`select actor, action, category, before, after, note from ops_audit`;
    expect(audit).toMatchObject({ actor: "ada", action: "config:fee_schedule", category: "FEE", before: "0.80%", after: "1.00%", note: "launch fee" });
    await writeFile(join(dir, "fee2.json"), JSON.stringify({ cashoutFeeBps: 90 }));
    expect(await runSet(["fee_schedule", "fee2.json", "--actor", "ada", "--reason", "x"], io())).toBe(1);
    expect(err.join("\n")).toContain("scheduled");
    expect(await count()).toBe(5);
  });

  it("accepts --effective-from", async () => {
    const code = await runSet(["fee_schedule", "fee.json", "--actor", "ada", "--reason", "later", "--effective-from", "2027-01-01T00:00:00Z"], io());
    expect(code).toBe(0);
    const [row] = await t.owner`select effective_from from config_versions where version = 2 and kind = 'fee_schedule'`;
    expect(row?.effective_from).toEqual(new Date("2027-01-01T00:00:00Z"));
    expect(out.join("\n")).toContain("v1");
  });

  it.each([
    ["no --actor", ["fee_schedule", "fee.json", "--reason", "x"]],
    ["no --reason", ["fee_schedule", "fee.json", "--actor", "ada"]],
    ["an empty --reason", ["fee_schedule", "fee.json", "--actor", "ada", "--reason", " "]],
    ["an unknown kind", ["fees", "fee.json", "--actor", "ada", "--reason", "x"]],
    ["a missing file", ["fee_schedule", "nope.json", "--actor", "ada", "--reason", "x"]],
    ["invalid JSON", ["fee_schedule", "broken.json", "--actor", "ada", "--reason", "x"]],
    ["an unknown key", ["fee_schedule", "badkey.json", "--actor", "ada", "--reason", "x"]],
    ["a bad --effective-from", ["fee_schedule", "fee.json", "--actor", "ada", "--reason", "x", "--effective-from", "soon"]],
    ["an unknown option", ["fee_schedule", "fee.json", "--actor", "ada", "--reason", "x", "--force"]],
  ])("refuses %s and writes nothing", async (_n, argv) => {
    expect(await runSet(argv, io())).toBe(1);
    expect(err.length).toBeGreaterThan(0);
    expect(await count()).toBe(4);
  });

  it.each([
    ["risk_settings with a minCashoutUsd above tier 1 perTxUsd", "risk_settings", { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "250.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }],
    ["limit_tiers with a tier 1 perTxUsd below minCashoutUsd", "limit_tiers", { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "0.50", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } }],
  ])("refuses %s and writes nothing", async (_n, kind, value) => {
    await writeFile(join(dir, "cross.json"), JSON.stringify(value));
    expect(await runSet([kind, "cross.json", "--actor", "ada", "--reason", "x"], io())).toBe(1);
    expect(err.join("\n")).toContain("minCashoutUsd exceeds tier 1 perTxUsd");
    expect(await count()).toBe(4);
  });

  it("accepts a risk_settings min equal to tier 1 perTxUsd", async () => {
    await writeFile(join(dir, "edge.json"), JSON.stringify({ driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "200.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }));
    expect(await runSet(["risk_settings", "edge.json", "--actor", "ada", "--reason", "x"], io())).toBe(0);
    expect(await count()).toBe(5);
  });

  it("config:set accepts the phase 4 example files", async () => {
    await writeFile(join(dir, "risk4.json"), JSON.stringify({ driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }));
    await writeFile(join(dir, "flags4.json"), JSON.stringify({ payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }));
    expect(await runSet(["risk_settings", "risk4.json", "--actor", "ada", "--reason", "phase 4"], io())).toBe(0);
    expect(await runSet(["feature_flags", "flags4.json", "--actor", "ada", "--reason", "phase 4"], io())).toBe(0);
    expect(await count()).toBe(6);
  });

  it("refuses without DATABASE_URL", async () => {
    expect(await runSet(["fee_schedule", "fee.json", "--actor", "ada", "--reason", "x"], { ...io(), env: {} })).toBe(1);
    expect(await count()).toBe(4);
  });

  it("never prints the connection URL on a database failure", async () => {
    const code = await runSet(["fee_schedule", "fee.json", "--actor", "ada", "--reason", "x"], { ...io(), env: { DATABASE_URL: "postgres://u:secretpw@127.0.0.1:1/none" } });
    expect(code).toBe(1);
    expect([...out, ...err].join("\n")).not.toContain("secretpw");
  });
});

describe("config:show", () => {
  it("prints the effective version of every kind", async () => {
    await runSet(["fee_schedule", "fee.json", "--actor", "ada", "--reason", "launch fee", "--effective-from", "2027-01-01T00:00:00Z"], io());
    out.length = 0;
    expect(await runShow([], io())).toBe(0);
    const text = out.join("\n");
    expect(text).toContain('fee_schedule v1 {"cashoutFeeBps":80}');
    expect(text).toContain("limit_tiers v1");
    expect(text).toContain("risk_settings v1");
    // jsonb does not keep key order, so check the line and each flag.
    const flagsLine = text.split("\n").find((l) => l.startsWith("feature_flags v1 ")) ?? "";
    for (const kv of ['"payoutsPaused":false', '"offrampFromAccount":false', '"sendsPaused":false', '"withdrawalsEnabled":false']) expect(flagsLine).toContain(kv);
    expect(text).toContain("seed");
  });
});
