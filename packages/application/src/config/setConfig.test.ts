import { can, type AdminRole } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { ConfigRepo, UnitOfWork } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { detailOf } from "../payouts/refusal.js";
import { cancelScheduled, setConfig } from "./setConfig.js";

const t = useTestDb();
const NOW = new Date("2026-12-10T10:00:00Z");
const DAY = 86_400_000;
const later = (ms: number) => new Date(NOW.getTime() + ms);
const clock = new FixedClock(NOW);
const deps = () => ({ uow: t.adminUow, clock });

const FEE = { cashoutFeeBps: 80 };
const TIERS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20, reconInfoBelowUsd: "1.00", reconStuckSeconds: 1800, reconPayoutFeeAllowanceUsd: "0.50", adjustmentOwnerAboveUsd: "100.00", adjustmentMaxUsd: "10000.00" };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };

beforeEach(async () => {
  for (const [kind, value] of [["fee_schedule", FEE], ["limit_tiers", TIERS], ["risk_settings", RISK], ["feature_flags", FLAGS]] as const) {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values (${kind}, 1, ${t.owner.json(value)}, '1970-01-01', 'seed', 'initial default')`;
  }
});

const ADMIN_ID = "0193a0a0-0000-7000-8000-000000000001";
const as = (role: AdminRole) => ({ can: (p: Parameters<typeof can>[1]) => can(role, p), audit: { adminId: ADMIN_ID, requestId: "req-1", auth: "platform" } });
const versions = async (kind: string) => (await t.owner<{ n: number }[]>`select count(*)::int as n from config_versions where kind = ${kind}`)[0]?.n;
const audits = () => t.owner<{ action: string; actor: string; admin_id: string | null; category: string | null; target: string | null; before: string | null; after: string | null; request_id: string | null; note: string | null }[]>`select * from ops_audit order by at, id`;
/**
 * A unit of work whose `insert` waits until two transactions have reached it (or 500 ms pass): without a lock both get
 * there having read the other's old value; with one, the second is still waiting on the lock and the first goes on.
 */
function insertBarrier(): UnitOfWork {
  let arrived = 0;
  let release = (): void => {};
  const gate = new Promise<void>((r) => (release = r));
  return {
    run: (fn) =>
      t.adminUow.run((r) => {
        const insert: ConfigRepo["insert"] = async (kind, value, meta) => {
          if (++arrived >= 2) release();
          await Promise.race([gate, new Promise((ok) => setTimeout(ok, 500))]);
          return r.config.insert(kind, value, meta);
        };
        return fn({ ...r, config: { ...r.config, insert } });
      }),
  };
}
const effectiveAt = <K extends "fee_schedule" | "limit_tiers" | "risk_settings" | "feature_flags">(kind: K, at: Date) => t.adminUow.run((r) => r.config.effective(kind, at));

describe("setConfig", () => {
  it("a change to a kind with a pending scheduled version is refused", async () => {
    const tiers = { tiers: { ...TIERS.tiers, "2": { ...TIERS.tiers["2"], dailyUsd: "3000.00" } } };
    const scheduled = await setConfig(deps(), { kind: "limit_tiers", value: tiers, effectiveFrom: later(2 * DAY), actor: "admin:x", reason: "Raise tier two", baseVersion: 1, ...as("operations") });
    expect(scheduled).toMatchObject({ kind: "ok", value: { version: 2, before: 1, cancelledScheduled: null } });

    // A "now" change to the same kind would be the highest version and silently override the scheduled one.
    const now = { tiers: { ...TIERS.tiers, "3": { ...TIERS.tiers["3"], dailyUsd: "20000.00" } } };
    const refused = await setConfig(deps(), { kind: "limit_tiers", value: now, effectiveFrom: NOW, actor: "admin:x", reason: "Raise tier three", baseVersion: 1, ...as("operations") });
    expect(refused).toMatchObject({ kind: "rejected", code: "CONFIG_SCHEDULE_PENDING" });
    expect(detailOf(refused)).toEqual({ version: "2", effectiveFrom: later(2 * DAY).toISOString() });
    // The CLI is held to the same rule.
    expect(await setConfig(deps(), { kind: "limit_tiers", value: now, effectiveFrom: NOW, actor: "ada", reason: "Raise tier three" })).toMatchObject({ code: "CONFIG_SCHEDULE_PENDING" });
    expect(await versions("limit_tiers")).toBe(2);
    expect((await effectiveAt("limit_tiers", later(2 * DAY))).value.tiers["2"].dailyUsd).toBe("3000.00");

    // Another kind is not held up: its own versions are separate.
    expect(await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 90 }, effectiveFrom: NOW, actor: "admin:x", reason: "Fee review", baseVersion: 1, ...as("operations") })).toMatchObject({ kind: "ok" });
  });

  it("cancelling a scheduled change makes the current value win at the scheduled time", async () => {
    await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 120 }, effectiveFrom: later(3 * DAY), actor: "admin:x", reason: "Planned rise", baseVersion: 1, ...as("operations") });
    expect((await effectiveAt("fee_schedule", later(3 * DAY))).value.cashoutFeeBps).toBe(120);

    const done = await cancelScheduled(deps(), { kind: "fee_schedule", actor: "admin:x", reason: "Rise postponed", ...as("operations") });
    expect(done).toMatchObject({ kind: "ok", value: { version: 3, cancelled: { version: 2, effectiveFrom: later(3 * DAY) } } });
    expect(await effectiveAt("fee_schedule", later(3 * DAY))).toEqual({ version: 3, value: FEE });
    expect(await effectiveAt("fee_schedule", NOW)).toEqual({ version: 3, value: FEE });
    // Nothing is pending any more: a new change goes through.
    expect(await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 90 }, effectiveFrom: NOW, actor: "admin:x", reason: "Fee review", baseVersion: 3, ...as("operations") })).toMatchObject({ kind: "ok" });

    const rows = await audits();
    const cancel = rows.find((r) => r.action === "config:fee_schedule:cancel-scheduled");
    expect(cancel).toMatchObject({ category: "FEE", admin_id: ADMIN_ID, note: "Rise postponed" });
    expect(cancel?.before).toContain("v2");
    // Nothing scheduled: nothing to cancel, nothing written.
    expect(await cancelScheduled(deps(), { kind: "limit_tiers", actor: "admin:x", reason: "Nothing", ...as("operations") })).toMatchObject({ kind: "rejected", code: "CONFIG_UNCHANGED" });
  });

  it("a limit change that breaks minCashoutUsd is refused with the cross-kind message", async () => {
    const tiers = { tiers: { ...TIERS.tiers, "1": { ...TIERS.tiers["1"], perTxUsd: "0.50" } } };
    const r = await setConfig(deps(), { kind: "limit_tiers", value: tiers, effectiveFrom: NOW, actor: "admin:x", reason: "Lower tier one", baseVersion: 1, ...as("owner") });
    expect(r).toMatchObject({ kind: "rejected", code: "CONFIG_INVALID" });
    expect(r.kind === "rejected" && r.message).toContain("minCashoutUsd exceeds tier 1 perTxUsd");
    expect(await versions("limit_tiers")).toBe(1);
    expect(await audits()).toHaveLength(0);
  });

  it("an unchanged value is CONFIG_UNCHANGED", async () => {
    expect(await setConfig(deps(), { kind: "fee_schedule", value: FEE, effectiveFrom: NOW, actor: "admin:x", reason: "Same again", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "rejected", code: "CONFIG_UNCHANGED" });
    expect(await versions("fee_schedule")).toBe(1);
  });

  it("a time 91 days ahead is refused, as is one more than a minute past", async () => {
    for (const at of [later(91 * DAY), later(-61_000)]) {
      expect(await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 90 }, effectiveFrom: at, actor: "admin:x", reason: "Fee review", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "rejected", code: "CONFIG_INVALID" });
    }
    expect(await versions("fee_schedule")).toBe(1);
    expect(await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 90 }, effectiveFrom: later(90 * DAY), actor: "admin:x", reason: "Fee review", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "ok" });
  });

  it("a kill switch set while a flag change is scheduled writes now, cancels the scheduled version and says so", async () => {
    await setConfig(deps(), { kind: "feature_flags", value: { ...FLAGS, tier3Enabled: true }, effectiveFrom: later(DAY), actor: "admin:x", reason: "Tier three launch", baseVersion: 1, ...as("operations") });
    const r = await setConfig(deps(), { kind: "feature_flags", value: { ...FLAGS, payoutsPaused: true }, effectiveFrom: NOW, actor: "admin:x", reason: "Provider outage", baseVersion: 1, kill: true, ...as("operations") });
    expect(r).toEqual({ kind: "ok", value: { version: 3, before: 1, cancelledScheduled: { version: 2, effectiveFrom: later(DAY) } } });
    // The kill value holds past the scheduled time: the scheduled change is gone.
    expect(await effectiveAt("feature_flags", later(DAY))).toEqual({ version: 3, value: { ...FLAGS, payoutsPaused: true } });
    const rows = (await audits()).filter((a) => a.action === "config:feature_flags");
    expect(rows).toHaveLength(2);
    const kill = rows.find((a) => a.target === "payoutsPaused");
    expect(kill).toMatchObject({ category: "FLG", before: "Off", request_id: "req-1" });
    expect(kill?.after).toBe("On; cancelled scheduled v2 for 2026-12-11 11:00 WAT");
  });

  it("a kill switch needs config.kill, not config.flags, and changes only its own key", async () => {
    const noKill = { can: (p: string) => p !== "config.kill", audit: as("operations").audit };
    expect(await setConfig(deps(), { kind: "feature_flags", value: { ...FLAGS, sendsPaused: true }, effectiveFrom: NOW, actor: "admin:x", reason: "Outage", baseVersion: 1, kill: true, ...noKill })).toMatchObject({ code: "ADMIN_FORBIDDEN" });
    expect(await setConfig(deps(), { kind: "feature_flags", value: { ...FLAGS, sendsPaused: true, tier3Enabled: true }, effectiveFrom: NOW, actor: "admin:x", reason: "Outage", baseVersion: 1, kill: true, ...as("operations") })).toMatchObject({ code: "VALIDATION" });
    expect(await versions("feature_flags")).toBe(1);
  });

  it("operations cannot change adjustmentOwnerAboveUsd or adjustmentMaxUsd; an owner can", async () => {
    for (const key of ["adjustmentOwnerAboveUsd", "adjustmentMaxUsd"] as const) {
      const value = { ...RISK, [key]: key === "adjustmentMaxUsd" ? "20000.00" : "200.00" };
      const r = await setConfig(deps(), { kind: "risk_settings", value, effectiveFrom: NOW, actor: "admin:x", reason: "Thresholds", baseVersion: 1, ...as("operations") });
      expect(r).toMatchObject({ kind: "rejected", code: "ADMIN_FORBIDDEN" });
      expect(detailOf(r)).toEqual({ permission: "team.manage" });
    }
    expect(await versions("risk_settings")).toBe(1);
    expect(await setConfig(deps(), { kind: "risk_settings", value: { ...RISK, adjustmentMaxUsd: "20000.00" }, effectiveFrom: NOW, actor: "admin:x", reason: "Thresholds", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "ok" });
    // Operations still changes the keys its own permission covers.
    expect(await setConfig(deps(), { kind: "risk_settings", value: { ...RISK, adjustmentMaxUsd: "20000.00", minSendUsd: "2.00" }, effectiveFrom: NOW, actor: "admin:x", reason: "Minimum send", baseVersion: 2, ...as("operations") })).toMatchObject({ kind: "ok" });
  });

  it("the console changes only CONFIG_EDITABLE keys, within the console's bounds; the CLI keeps the shape's", async () => {
    const drift = await setConfig(deps(), { kind: "risk_settings", value: { ...RISK, driftToleranceBps: 60 }, effectiveFrom: NOW, actor: "admin:x", reason: "Drift", baseVersion: 1, ...as("owner") });
    expect(drift).toMatchObject({ kind: "rejected", code: "ADMIN_FORBIDDEN" });
    const fee = await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 600 }, effectiveFrom: NOW, actor: "admin:x", reason: "Fee", baseVersion: 1, ...as("owner") });
    expect(fee).toMatchObject({ kind: "rejected", code: "CONFIG_INVALID" });
    expect(detailOf(fee)).toEqual({ issues: "cashoutFeeBps" });
    expect(await versions("fee_schedule")).toBe(1);
    // The CLI: no permission checks, the shape's bounds (cashoutFeeBps up to 1000), and any key.
    expect(await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 600 }, effectiveFrom: NOW, actor: "ada", reason: "Fee" })).toMatchObject({ kind: "ok" });
    expect(await setConfig(deps(), { kind: "risk_settings", value: { ...RISK, driftToleranceBps: 60 }, effectiveFrom: NOW, actor: "ada", reason: "Drift" })).toMatchObject({ kind: "ok" });
  });

  it("the console's shortest quote lifetime is 30 seconds", async () => {
    for (const s of [0, 29]) {
      const r = await setConfig(deps(), { kind: "risk_settings", value: { ...RISK, quoteTtlSeconds: s }, effectiveFrom: NOW, actor: "admin:x", reason: "Quotes", baseVersion: 1, ...as("owner") });
      expect(r).toMatchObject({ kind: "rejected", code: "CONFIG_INVALID" });
      expect(detailOf(r)).toEqual({ issues: "quoteTtlSeconds" });
    }
    expect(await setConfig(deps(), { kind: "risk_settings", value: { ...RISK, quoteTtlSeconds: 30 }, effectiveFrom: NOW, actor: "admin:x", reason: "Quotes", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "ok" });
  });

  it("a value that fails its shape is CONFIG_INVALID naming the paths", async () => {
    const r = await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: "lots", extra: 1 }, effectiveFrom: NOW, actor: "admin:x", reason: "Fee", baseVersion: 1, ...as("owner") });
    expect(r).toMatchObject({ kind: "rejected", code: "CONFIG_INVALID" });
    expect(detailOf(r)?.["issues"]).toContain("cashoutFeeBps");
  });

  it("a change made from a stale baseVersion is CONFLICT and writes nothing", async () => {
    expect(await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 90 }, effectiveFrom: NOW, actor: "admin:a", reason: "Fee", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "ok" });
    // A second admin, editing from the page they loaded at version 1.
    expect(await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 100 }, effectiveFrom: NOW, actor: "admin:b", reason: "Fee", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "rejected", code: "CONFLICT" });
    expect(await versions("fee_schedule")).toBe(2);
    expect(await audits()).toHaveLength(1);
  });

  it("two changes from the same base at once: one wins, the other is CONFLICT", async () => {
    const both = await Promise.all([90, 100].map((bps) => setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: bps }, effectiveFrom: NOW, actor: "admin:a", reason: "Fee", baseVersion: 1, ...as("owner") })));
    expect(both.map((o) => o.kind).sort()).toEqual(["ok", "rejected"]);
    expect(both.find((o) => o.kind === "rejected")).toMatchObject({ code: "CONFLICT" });
    expect(await versions("fee_schedule")).toBe(2);
  });

  it("every change audits before and after as rendered values", async () => {
    expect(await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 90 }, effectiveFrom: NOW, actor: `admin:${ADMIN_ID}`, reason: "Fee review", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "ok" });
    const value = { ...RISK, minCashoutUsd: "2.00", quoteTtlSeconds: 90 };
    expect(await setConfig(deps(), { kind: "risk_settings", value, effectiveFrom: NOW, actor: `admin:${ADMIN_ID}`, reason: "Minimums", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "ok" });
    const rows = await audits();
    const fee = rows.find((a) => a.action === "config:fee_schedule");
    const risk = rows.find((a) => a.action === "config:risk_settings");
    expect(fee).toMatchObject({ action: "config:fee_schedule", actor: `admin:${ADMIN_ID}`, admin_id: ADMIN_ID, request_id: "req-1", category: "FEE", target: "Cash-out fee", before: "0.80%", after: "0.90%", note: "Fee review" });
    expect(risk).toMatchObject({ action: "config:risk_settings", category: "FEE", target: "Minimum cash-out; Quote lifetime", before: "$1.00; 60 s", after: "$2.00; 90 s" });
  });

  it("a limit change that breaks a scheduled risk change is refused, and the other way round", async () => {
    // risk_settings minCashoutUsd 5.00 is scheduled for tomorrow; lowering tier 1 perTxUsd to 2.00 today would stop every quote then.
    expect(await setConfig(deps(), { kind: "risk_settings", value: { ...RISK, minCashoutUsd: "5.00" }, effectiveFrom: later(DAY), actor: "admin:x", reason: "Raise minimum", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "ok" });
    const lower = { tiers: { ...TIERS.tiers, "1": { ...TIERS.tiers["1"], perTxUsd: "2.00" } } };
    const r = await setConfig(deps(), { kind: "limit_tiers", value: lower, effectiveFrom: NOW, actor: "admin:x", reason: "Lower tier one", baseVersion: 1, ...as("owner") });
    expect(r).toMatchObject({ kind: "rejected", code: "CONFIG_INVALID" });
    expect(r.kind === "rejected" && r.message).toContain("minCashoutUsd exceeds tier 1 perTxUsd");
    expect(await versions("limit_tiers")).toBe(1);
  });

  it("a risk change that breaks a scheduled limit change is refused", async () => {
    const lower = { tiers: { ...TIERS.tiers, "1": { ...TIERS.tiers["1"], perTxUsd: "2.00" } } };
    expect(await setConfig(deps(), { kind: "limit_tiers", value: lower, effectiveFrom: later(DAY), actor: "admin:x", reason: "Lower tier one", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "ok" });
    const r = await setConfig(deps(), { kind: "risk_settings", value: { ...RISK, minCashoutUsd: "5.00" }, effectiveFrom: NOW, actor: "admin:x", reason: "Raise minimum", baseVersion: 1, ...as("owner") });
    expect(r).toMatchObject({ kind: "rejected", code: "CONFIG_INVALID" });
    expect(r.kind === "rejected" && r.message).toContain("minCashoutUsd exceeds tier 1 perTxUsd");
    expect(await versions("risk_settings")).toBe(1);
  });

  it("a limit change and a risk change that only break the rule together: exactly one is written", async () => {
    const lower = { tiers: { ...TIERS.tiers, "1": { ...TIERS.tiers["1"], perTxUsd: "2.00" } } };
    // Each passes alone; together tier 1 perTxUsd 2.00 is below minCashoutUsd 5.00. Both locks, in one order, make
    // the second see the first.
    const gated = { uow: insertBarrier(), clock };
    const both = await Promise.all([
      setConfig(gated, { kind: "limit_tiers", value: lower, effectiveFrom: NOW, actor: "admin:x", reason: "Lower tier one", ...as("owner") }),
      setConfig(gated, { kind: "risk_settings", value: { ...RISK, minCashoutUsd: "5.00" }, effectiveFrom: NOW, actor: "admin:x", reason: "Raise minimum", ...as("owner") }),
    ]);
    expect(both.filter((o) => o.kind === "ok")).toHaveLength(1);
    expect(both.find((o) => o.kind === "rejected")).toMatchObject({ code: "CONFIG_INVALID" });
    expect(((await versions("limit_tiers")) ?? 0) + ((await versions("risk_settings")) ?? 0)).toBe(3);
  });

  it("cancelling needs the permissions of the keys the scheduled change touches", async () => {
    expect(await setConfig(deps(), { kind: "risk_settings", value: { ...RISK, adjustmentMaxUsd: "20000.00" }, effectiveFrom: later(DAY), actor: "admin:o", reason: "Thresholds", baseVersion: 1, ...as("owner") })).toMatchObject({ kind: "ok" });
    const r = await cancelScheduled(deps(), { kind: "risk_settings", actor: "admin:x", reason: "Not yet", ...as("operations") });
    expect(r).toMatchObject({ kind: "rejected", code: "ADMIN_FORBIDDEN" });
    expect(detailOf(r)).toEqual({ permission: "team.manage" });
    expect(await versions("risk_settings")).toBe(2);
    expect(await cancelScheduled(deps(), { kind: "risk_settings", actor: "admin:o", reason: "Not yet", ...as("owner") })).toMatchObject({ kind: "ok" });
  });

  it("cancelling with nothing in effect yet is refused, not an error", async () => {
    // Before 1970 every seeded version is still scheduled.
    const early = { uow: t.adminUow, clock: new FixedClock(new Date("1969-12-31T23:00:00Z")) };
    expect(await cancelScheduled(early, { kind: "fee_schedule", actor: "admin:x", reason: "Nothing yet", ...as("owner") })).toMatchObject({ kind: "rejected", code: "CONFLICT" });
    expect(await versions("fee_schedule")).toBe(1);
  });

  it("cancelling races a kill switch or an edit, and the scheduled change never takes effect", async () => {
    await setConfig(deps(), { kind: "feature_flags", value: { ...FLAGS, tier3Enabled: true }, effectiveFrom: later(DAY), actor: "admin:x", reason: "Tier three launch", baseVersion: 1, ...as("owner") });
    const [cancel, kill] = await Promise.all([
      cancelScheduled(deps(), { kind: "feature_flags", actor: "admin:x", reason: "Not yet", ...as("owner") }),
      setConfig(deps(), { kind: "feature_flags", value: { ...FLAGS, payoutsPaused: true }, effectiveFrom: NOW, actor: "admin:x", reason: "Outage", kill: true, ...as("owner") }),
    ]);
    expect(kill).toMatchObject({ kind: "ok" });
    // Kill first: nothing is left to cancel. Cancel first: the kill writes on top of the kept value.
    if (cancel.kind !== "ok") expect(cancel).toMatchObject({ code: "CONFIG_UNCHANGED" });
    expect((await effectiveAt("feature_flags", later(DAY))).value).toEqual({ ...FLAGS, payoutsPaused: true });

    await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 120 }, effectiveFrom: later(DAY), actor: "admin:x", reason: "Planned rise", baseVersion: 1, ...as("owner") });
    const [cancelFee, edit] = await Promise.all([
      cancelScheduled(deps(), { kind: "fee_schedule", actor: "admin:x", reason: "Not yet", ...as("owner") }),
      setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 90 }, effectiveFrom: NOW, actor: "admin:x", reason: "Fee review", baseVersion: 1, ...as("owner") }),
    ]);
    expect(cancelFee).toMatchObject({ kind: "ok" });
    // Edit first: a change is scheduled. Cancel first: the base it was made from has moved.
    expect(edit.kind === "rejected" && ["CONFIG_SCHEDULE_PENDING", "CONFLICT"].includes(edit.code)).toBe(true);
    expect((await effectiveAt("fee_schedule", later(DAY))).value).toEqual(FEE);
    expect(await versions("fee_schedule")).toBe(3);
  });

  it("a kill switch already in the requested state, with nothing scheduled, answers the current version and writes nothing", async () => {
    const r = await setConfig(deps(), { kind: "feature_flags", value: FLAGS, effectiveFrom: NOW, actor: "admin:x", reason: "Outage over", baseVersion: 1, kill: true, ...as("owner") });
    expect(r).toEqual({ kind: "ok", value: { version: 1, before: 1, cancelledScheduled: null } });
    expect(await versions("feature_flags")).toBe(1);
    expect(await audits()).toHaveLength(0);
  });

  it("the kill switches change only through the kill path", async () => {
    for (const key of ["payoutsPaused", "sendsPaused"]) {
      const r = await setConfig(deps(), { kind: "feature_flags", value: { ...FLAGS, [key]: true }, effectiveFrom: NOW, actor: "admin:x", reason: "Pause", baseVersion: 1, ...as("owner") });
      expect(r).toMatchObject({ kind: "rejected", code: "VALIDATION" });
    }
    expect(await versions("feature_flags")).toBe(1);
  });

  it("a reason with personal data is refused and nothing is written", async () => {
    expect(await setConfig(deps(), { kind: "fee_schedule", value: { cashoutFeeBps: 90 }, effectiveFrom: NOW, actor: "admin:x", reason: "asked by a@b.co", baseVersion: 1, ...as("owner") })).toMatchObject({ code: "ADMIN_REASON_PII" });
    expect(await versions("fee_schedule")).toBe(1);
  });
});
