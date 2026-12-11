import { CONFIG_EDITABLE, type ConfigEditable } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { FLAG_INFO, flagDiff, groupOf, historyOf, impactLines, inputText, parseSetting, watIso, whenLabel, withValue } from "./settings";

const entry = (key: string): ConfigEditable => {
  const e = CONFIG_EDITABLE.find((x) => x.path.join(".") === key);
  if (!e) throw new Error(key);
  return e;
};
const NOW = new Date("2026-12-11T09:00:00Z"); // 10:00 WAT, Fri 11 Dec

describe("settings", () => {
  it("groups the rows as the drawing does, reconciliation last", () => {
    expect(groupOf(entry("cashoutFeeBps"))).toBe("Fees and quotes");
    expect(groupOf(entry("quoteTtlSeconds"))).toBe("Fees and quotes");
    expect(groupOf(entry("tiers.2.perTxUsd"))).toBe("Limits by tier");
    expect(groupOf(entry("reconStuckSeconds"))).toBe("Reconciliation settings");
    expect(groupOf(entry("adjustmentMaxUsd"))).toBe("Reconciliation settings");
  });

  it("puts a stored value in the form's units", () => {
    expect(inputText("bps", "80")).toBe("0.80");
    expect(inputText("usd", "200.00")).toBe("200.00");
    expect(inputText("seconds", "60")).toBe("60");
  });

  it("reads a typed value into the stored one, inside the console's bounds", () => {
    expect(parseSetting(entry("cashoutFeeBps"), "0.9")).toEqual({ ok: true, value: 90 });
    expect(parseSetting(entry("cashoutFeeBps"), "1.25%")).toEqual({ ok: true, value: 125 });
    expect(parseSetting(entry("cashoutFeeBps"), "5.01")).toEqual({ ok: false, error: "Cash-out fee must be between 0.00% and 5.00%." });
    expect(parseSetting(entry("cashoutFeeBps"), "0.125")).toEqual({ ok: false, error: "Use at most two decimals." });
    expect(parseSetting(entry("minCashoutUsd"), "$1,500.5")).toEqual({ ok: true, value: "1500.50" });
    expect(parseSetting(entry("minCashoutUsd"), "0")).toEqual({ ok: false, error: "Minimum cash-out must be between $0.01 and $1,000,000.00." });
    expect(parseSetting(entry("quoteTtlSeconds"), "90")).toEqual({ ok: true, value: 90 });
    expect(parseSetting(entry("quoteTtlSeconds"), "20")).toEqual({ ok: false, error: "Quote lifetime must be between 30 s and 86,400 s." });
    expect(parseSetting(entry("quoteTtlSeconds"), "1.5")).toEqual({ ok: false, error: "Use whole seconds." });
    expect(parseSetting(entry("quoteTtlSeconds"), "  ")).toBeNull();
    expect(parseSetting(entry("minSendUsd"), "abc")).toEqual({ ok: false, error: "Enter a number." });
  });

  it("sets one key of a whole value without touching the rest", () => {
    const v = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "100.00" }, "2": { dailyUsd: "2000.00" } }, other: 1 };
    const out = withValue(v, ["tiers", "1", "perTxUsd"], "150.00");
    expect(out).toEqual({ tiers: { "1": { dailyUsd: "200.00", perTxUsd: "150.00" }, "2": { dailyUsd: "2000.00" } }, other: 1 });
    expect(v.tiers["1"].perTxUsd).toBe("100.00");
  });

  it("reads a date and time in WAT", () => {
    expect(watIso("2026-12-12", "18:00")).toBe("2026-12-12T17:00:00.000Z");
    expect(watIso("2026-12-12", "")).toBeNull();
    expect(watIso("nonsense", "18:00")).toBeNull();
    expect(whenLabel("now", NOW)).toBe("the moment you confirm");
    expect(whenLabel("2026-12-11T17:00:00.000Z", NOW)).toBe("18:00 WAT today");
    expect(whenLabel("2026-12-12T17:00:00.000Z", NOW)).toBe("18:00 WAT on Sat 12 Dec");
  });

  it("says what a change does, from the config alone", () => {
    const fee = entry("cashoutFeeBps");
    expect(impactLines(fee, "80", 90, "the moment you confirm", "60")).toEqual([
      "Applies to quotes created after the moment you confirm. Quotes already shown keep 0.80% until they expire (60 s).",
    ]);
    expect(impactLines(entry("minCashoutUsd"), "1.00", "5.00", "18:00 WAT today", "60")).toEqual([
      "Applies to cash-outs started after 18:00 WAT today. Cash-outs under $5.00 will be blocked with “The smallest cash-out is $5.00”.",
    ]);
    expect(impactLines(entry("minSendUsd"), "5.00", "1.00", "18:00 WAT today", "60")).toEqual(["Applies to sends started after 18:00 WAT today. Smaller amounts become possible."]);
    expect(impactLines(entry("quoteTtlSeconds"), "60", 90, "18:00 WAT today", "60")).toEqual(["Applies to quotes created after 18:00 WAT today. Quotes already shown keep 60 s until they expire."]);
    expect(impactLines(entry("tiers.1.inDailyUsd"), "1000.00", "2000.00", "18:00 WAT today", "60")).toEqual([
      "Applies from 18:00 WAT today. Nothing is refused: a case opens the first time a user receives more than $2,000.00 in a Lagos day.",
    ]);
    expect(impactLines(entry("tiers.1.dailyUsd"), "200.00", "100.00", "18:00 WAT today", "60")).toEqual([
      "Applies from 18:00 WAT today. Today's totals carry over, so what a user has already sent out today counts against the new limit.",
      "Users above the new limit today can't send out again until 00:00 WAT.",
    ]);
    expect(impactLines(entry("tiers.1.perTxUsd"), "200.00", "300.00", "18:00 WAT today", "60")[1]).toBe("Users held back by the old limit can send out more.");
    expect(impactLines(entry("adjustmentOwnerAboveUsd"), "100.00", "150.00", "18:00 WAT today", "60")).toEqual([
      "Applies from 18:00 WAT today. Adjustments of $150.00 or more need an Owner to approve. Ones already proposed use the value they were proposed under.",
    ]);
    expect(impactLines(entry("adjustmentMaxUsd"), "100.00", "150.00", "18:00 WAT today", "60")).toEqual(["Applies from 18:00 WAT today. Adjustments above $150.00 can't be proposed."]);
    expect(impactLines(entry("reconStuckSeconds"), "1800", 3600, "18:00 WAT today", "60")).toEqual([
      "Applies from the first reconciliation run after 18:00 WAT today. Cases already open keep their severity.",
    ]);
  });

  it("lists the keys a scheduled flag version changes, and describes every flag", () => {
    const now = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };
    expect(flagDiff(now, { ...now, tier3Enabled: true, recoveryEnabled: false })).toEqual([
      { key: "tier3Enabled", to: true },
      { key: "recoveryEnabled", to: false },
    ]);
    expect(Object.keys(FLAG_INFO).sort()).toEqual(Object.keys(now).sort());
    expect(FLAG_INFO.payoutsPaused).toMatchObject({ noun: "Payouts" });
    expect(FLAG_INFO.sendsPaused).toMatchObject({ noun: "Sends" });
  });

  it("keeps one key's history: the versions that changed it, newest first", () => {
    const rows = [
      { version: 3, at: "2026-12-11T09:00:00.000Z", effectiveFrom: "2026-12-11T09:00:00.000Z", actor: "Ope", reason: "Keep it", changes: [{ path: "cashoutFeeBps", before: "120", after: "80" }] },
      { version: 2, at: "2026-12-10T09:00:00.000Z", effectiveFrom: "2026-12-12T09:00:00.000Z", actor: "Ope", reason: "Rise", changes: [{ path: "cashoutFeeBps", before: "80", after: "120" }] },
      { version: 1, at: "1970-01-01T00:00:00.000Z", effectiveFrom: "1970-01-01T00:00:00.000Z", actor: "seed", reason: "initial", changes: [{ path: "other", before: null, after: "1" }, { path: "cashoutFeeBps", before: null, after: "80" }] },
    ];
    expect(historyOf(rows, ["cashoutFeeBps"]).map((r) => [r.version, r.before, r.after])).toEqual([
      [3, "120", "80"],
      [2, "80", "120"],
      [1, null, "80"],
    ]);
    expect(historyOf(rows, ["other"]).map((r) => r.version)).toEqual([1]);
  });
});
