import type { ReconCaseEvent, ReconRunView } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import {
  reverseOffered,
  adjustmentCheck,
  adjustmentsOf,
  caseEventLine,
  caseTemplates,
  chainRefused,
  changeIdsOf,
  contactsConfirm,
  limitsOf,
  moveLimit,
  namedLegs,
  needsOwnerAt,
  pendingAdjustment,
  plainDollars,
  previewPostings,
  runDuration,
  runResult,
  runState,
  specOf,
  templatesFor,
} from "./recon";

const HOLDER = "holder:fake:acct_1:USDC";

describe("templatesFor", () => {
  it("offers only the templates valid for the case kind", () => {
    expect(templatesFor("wallet_shortfall")).toEqual(["debit_user", "holder_loss"]);
    expect(templatesFor("wallet_surplus")).toEqual(["credit_user", "holder_surplus"]);
    expect(templatesFor("fee_wallet")).toEqual(["fee_wallet_sweep"]);
    for (const k of ["negative_balance", "reserve_mismatch", "payout_mismatch", "stuck_payout", "stuck_transfer", "unsupported_asset", "anything"]) {
      expect(templatesFor(k), k).toEqual([]);
    }
  });
});

describe("previewPostings", () => {
  it("shows every leg of the template's entry, from the domain's adjustmentEntry", () => {
    expect(previewPostings("debit_user", { username: "ada", holderKey: HOLDER, amount: "30000000" })).toEqual([
      { account: "user:@ada:available", debit: "30000000", credit: null },
      { account: HOLDER, debit: null, credit: "30000000" },
    ]);
    expect(previewPostings("holder_loss", { username: "ada", holderKey: HOLDER, amount: "5" })).toEqual([
      { account: "settle:losses", debit: "5", credit: null },
      { account: HOLDER, debit: null, credit: "5" },
    ]);
    expect(previewPostings("fee_wallet_sweep", { username: null, holderKey: "settle:fee_wallet", amount: "32600000" })).toEqual([
      { account: "external:fee_sweeps", debit: "32600000", credit: null },
      { account: "settle:fee_wallet", debit: null, credit: "32600000" },
    ]);
    expect(previewPostings("suspense_to_user", { username: "ada", holderKey: HOLDER, amount: "1" })?.map((p) => p.account)).toEqual(["settle:suspense", "user:@ada:available"]);
  });

  it("is null for an amount or a subject the entry can't be built from", () => {
    expect(previewPostings("debit_user", { username: "ada", holderKey: HOLDER, amount: undefined })).toBeNull();
    expect(previewPostings("debit_user", { username: "ada", holderKey: HOLDER, amount: "0" })).toBeNull();
    expect(previewPostings("debit_user", { username: null, holderKey: HOLDER, amount: "1" })).toBeNull();
    expect(previewPostings("holder_loss", { username: "ada", holderKey: "settle:fee_wallet", amount: "1" })).toBeNull();
  });
});

describe("namedLegs", () => {
  it("names the user's accounts by username, as the preview does", () => {
    const legs = { debits: ["user:0192f0a0-0000-7000-8000-0000000000a1:available"], credits: [HOLDER] };
    expect(namedLegs(legs, "ada")).toEqual({ debits: ["user:@ada:available"], credits: [HOLDER] });
    expect(namedLegs(legs, null)).toEqual(legs);
  });
});

describe("specOf", () => {
  it("names the user by username, as the api takes it", () => {
    expect(specOf("debit_user", { username: "ada", holderKey: HOLDER, amount: "30000000" })).toEqual({ template: "debit_user", username: "ada", holderKey: HOLDER, amount: "30000000" });
    expect(specOf("holder_surplus", { username: "ada", holderKey: HOLDER, amount: "1" })).toEqual({ template: "holder_surplus", holderKey: HOLDER, amount: "1" });
    expect(specOf("suspense_to_user", { username: "ada", holderKey: HOLDER, amount: "1" })).toEqual({ template: "suspense_to_user", username: "ada", amount: "1" });
    expect(specOf("fee_wallet_sweep", { username: null, holderKey: "settle:fee_wallet", amount: "1" })).toEqual({ template: "fee_wallet_sweep", amount: "1" });
  });
});

describe("adjustment amounts", () => {
  it("prefills the case amount as plain dollars, never through a float", () => {
    expect(plainDollars("30000000")).toBe("30.00");
    expect(plainDollars("384512")).toBe("0.384512");
    expect(plainDollars("123456789012345678")).toBe("123456789012.345678");
  });

  it("needs an Owner at or above the threshold", () => {
    expect(needsOwnerAt("100000000", "100")).toBe(true);
    expect(needsOwnerAt("99999999", "100")).toBe(false);
    expect(needsOwnerAt("100000000", "100.5")).toBe(false);
    expect(needsOwnerAt("1", undefined)).toBe(false);
  });

  it("refuses no amount, one over the largest adjustment, and one over the case without a typed CONFIRM", () => {
    const base = { caseAmount: "30000000", maxUsd: "1000", typed: "" };
    expect(adjustmentCheck({ ...base, text: "" })).toEqual({ error: "Enter an amount." });
    expect(adjustmentCheck({ ...base, text: "abc" })).toEqual({ error: "Enter an amount." });
    expect(adjustmentCheck({ ...base, text: "0" })).toEqual({ error: "Enter an amount." });
    expect(adjustmentCheck({ ...base, text: "30" })).toEqual({ amount: "30000000", over: false });
    expect(adjustmentCheck({ ...base, text: "12.5" })).toEqual({ amount: "12500000", over: false });
    expect(adjustmentCheck({ ...base, text: "1000.01" })).toEqual({ error: "The largest adjustment is $1,000.00." });
    expect(adjustmentCheck({ ...base, text: "30.000001" })).toEqual({ error: "That is more than this case's $30.00. Type CONFIRM to propose it anyway.", over: true });
    expect(adjustmentCheck({ ...base, text: "31", typed: "confirm" })).toEqual({ error: "That is more than this case's $30.00. Type CONFIRM to propose it anyway.", over: true });
    expect(adjustmentCheck({ ...base, text: "31", typed: " CONFIRM " })).toEqual({ amount: "31000000", over: true });
    // No case amount (a reversal, or a move out of suspense with nothing known): no ceiling but the largest.
    expect(adjustmentCheck({ ...base, caseAmount: null, text: "999" })).toEqual({ amount: "999000000", over: false });
  });

  it("never lets a holder adjustment on a wallet case move more than the case, CONFIRM or not", () => {
    const capped = { caseAmount: "30000000", maxUsd: "1000", typed: "", capped: true };
    expect(adjustmentCheck({ ...capped, text: "30" })).toEqual({ amount: "30000000", over: false });
    expect(adjustmentCheck({ ...capped, text: "30.01" })).toEqual({ error: "Hold or write off at most this case's $30.00." });
    expect(adjustmentCheck({ ...capped, text: "30.01", typed: "CONFIRM" })).toEqual({ error: "Hold or write off at most this case's $30.00." });
  });

  it("never lets a move take more than suspense holds, CONFIRM or not", () => {
    const move = { caseAmount: "3000000", maxUsd: "1000", typed: "", held: "3000000" };
    expect(adjustmentCheck({ ...move, text: "3" })).toEqual({ amount: "3000000", over: false });
    expect(adjustmentCheck({ ...move, text: "3.01" })).toEqual({ error: "Only $3.00 is in suspense for this case." });
    expect(adjustmentCheck({ ...move, text: "3.01", typed: "CONFIRM" })).toEqual({ error: "Only $3.00 is in suspense for this case." });
  });
});

describe("runState", () => {
  const run = (id: string, status: string): ReconRunView => ({
    id,
    label: null,
    trigger: "manual",
    status,
    requestedAt: null,
    startedAt: null,
    finishedAt: null,
    walletsChecked: 0,
    walletsUnchecked: 0,
    found: 0,
    opened: 0,
    errorCode: null,
    ledgerTotal: null,
    chainTotal: null,
  });

  it("a requested run waits until the worker starts it, then runs until it ends", () => {
    expect(runState([], "r1")).toBe("waiting");
    expect(runState([run("r1", "requested")], "r1")).toBe("waiting");
    expect(runState([run("r1", "running")], "r1")).toBe("running");
    for (const s of ["completed", "partial", "failed"]) expect(runState([run("r0", "running"), run("r1", s)], "r1")).toBe("done");
  });
});

describe("not_me chain lines", () => {
  const lines = [
    "change 0192f0a0-0000-7000-8000-00000000000a made 2026-11-14T09:12:00.000Z live new email t···@new.example link works",
    "change 0192f0a0-0000-7000-8000-00000000000b made 2026-11-16T13:58:00.000Z undone 2026-11-16T14:00:00.000Z new phone ···9981 link used",
    "verdict: refused (a): 1 change(s) still live (listed above); the owner presses these links, newest first, then run this again",
    "call the contacts of the earliest change's snapshot: email t···@example.com, phone ···2222",
  ];

  it("lists the changes in the chain, oldest first, and whether the check refuses", () => {
    expect(changeIdsOf(lines)).toEqual(["0192f0a0-0000-7000-8000-00000000000a", "0192f0a0-0000-7000-8000-00000000000b"]);
    expect(chainRefused(lines)).toBe(true);
    expect(chainRefused(["change x made t undone u new email a link used", "verdict: clean"])).toBe(false);
    expect(chainRefused([])).toBe(false);
  });
});

describe("caseEventLine", () => {
  const ev = (event: string, who: string, detail: Record<string, unknown> = {}): ReconCaseEvent => ({ id: "e", at: "2026-11-16T13:52:04.000Z", who, event, detail });

  it("says what happened and who did it, the system as the system", () => {
    expect(caseEventLine(ev("opened", "Reconciliation", { amount: "250000000" }))).toEqual({ title: "Opened", detail: "Found by reconciliation, $250.00", wait: false });
    expect(caseEventLine(ev("seen", "Reconciliation", { amount: "250000000" }))).toEqual({ title: "Seen again", detail: "Still $250.00", wait: false });
    expect(caseEventLine(ev("seen", "Reconciliation", { amount: "1000000", recurred: true }))).toEqual({ title: "Seen again", detail: "Back after it cleared, $1.00", wait: false });
    expect(caseEventLine(ev("cleared", "Reconciliation"))).toEqual({ title: "Cleared", detail: "A run read the wallet and the difference was gone.", wait: false });
    expect(caseEventLine(ev("escalated", "Sade Support", { note: "Needs an Owner" }))).toEqual({ title: "Escalated", detail: "By Sade Support. Needs an Owner", wait: true });
    expect(caseEventLine(ev("resolved", "Olu Owner", { note: "Explained" }))).toEqual({ title: "Resolved", detail: "By Olu Owner. Explained", wait: false });
    expect(caseEventLine(ev("adjustment_proposed", "Ope Operations", { serial: "ADJ-0001" }))).toEqual({ title: "Adjustment proposed", detail: "ADJ-0001, by Ope Operations", wait: true });
    expect(caseEventLine(ev("adjustment_posted", "Olu Owner", { serial: "ADJ-0001" }))).toEqual({ title: "Adjustment posted", detail: "ADJ-0001, approved by Olu Owner", wait: false });
    expect(caseEventLine(ev("adjustment_rejected", "Olu Owner", { serial: "ADJ-0001" }))).toEqual({ title: "Adjustment rejected", detail: "ADJ-0001, by Olu Owner", wait: false });
    expect(caseEventLine(ev("adjustment_cancelled", "System", { serial: "ADJ-0001", reason: "expired" }))).toEqual({ title: "Adjustment cancelled", detail: "ADJ-0001, expired after 7 days", wait: false });
    expect(caseEventLine(ev("adjustment_cancelled", "Ope Operations", { serial: "ADJ-0001" }))).toEqual({ title: "Adjustment cancelled", detail: "ADJ-0001, by Ope Operations", wait: false });
  });
});

describe("run rows and limits", () => {
  const base: ReconRunView = {
    id: "r",
    label: "REC-1116-1430",
    trigger: "scheduled",
    status: "completed",
    requestedAt: null,
    startedAt: "2026-11-16T13:30:00.000Z",
    finishedAt: "2026-11-16T13:30:43.006Z",
    walletsChecked: 1284,
    walletsUnchecked: 0,
    found: 9,
    opened: 1,
    errorCode: null,
    ledgerTotal: null,
    chainTotal: null,
  };

  it("says how a run went, and how long it took", () => {
    expect(runResult(base)).toEqual({ state: "settled", label: "Completed" });
    expect(runResult({ ...base, status: "partial", walletsUnchecked: 371 })).toEqual({ state: "pending", label: "Partial, 371 wallets not read" });
    expect(runResult({ ...base, status: "failed", errorCode: "TIMEOUT" })).toEqual({ state: "failed", label: "Failed" });
    expect(runResult({ ...base, status: "running", finishedAt: null })).toEqual({ state: "pending", label: "Running" });
    expect(runDuration(base)).toBe("43 s");
    expect(runDuration({ ...base, finishedAt: "2026-11-16T13:32:10.000Z" })).toBe("2 min 10 s");
    expect(runDuration({ ...base, finishedAt: null })).toBe("");
  });

  it("reads the adjustment limits from the settings, in dollars", () => {
    const row = (path: string, value: string) => ({ kind: "risk_settings" as const, path: [path], label: "", help: "", unit: "usd" as const, perm: "team.manage" as const, value, version: 1, effectiveFrom: "", scheduled: null });
    expect(limitsOf({ rows: [row("adjustmentOwnerAboveUsd", "100"), row("adjustmentMaxUsd", "1000"), row("minSendUsd", "1")] })).toEqual({ ownerAboveUsd: "100", maxUsd: "1000" });
    expect(limitsOf(null)).toEqual({ ownerAboveUsd: undefined, maxUsd: undefined });
  });
});

describe("a case's adjustments", () => {
  const ev = (event: string, serial: string, i: number): ReconCaseEvent => ({ id: String(i), at: "2026-12-10T10:00:00Z", who: "Ifeoma", event, detail: { serial } }) as ReconCaseEvent;
  it("lists each serial with where it stands, and names the one waiting for approval", () => {
    const events = [ev("adjustment_proposed", "ADJ-1001", 1), ev("adjustment_rejected", "ADJ-1001", 2), ev("adjustment_proposed", "ADJ-1002", 3)];
    expect(adjustmentsOf(events)).toEqual([
      { serial: "ADJ-1001", state: "rejected" },
      { serial: "ADJ-1002", state: "waiting for approval" },
    ]);
    expect(pendingAdjustment(events)).toBe("ADJ-1002");
    expect(pendingAdjustment(events.slice(0, 2))).toBeNull();
    expect(pendingAdjustment([...events, ev("adjustment_cancelled", "ADJ-1002", 4)])).toBeNull();
  });
});

describe("moveLimit", () => {
  it("offers a move only while suspense holds money for the wallet, up to that figure", () => {
    expect(moveLimit({ kind: "wallet_surplus", userName: "ada", suspenseHeld: "3000000" })).toBe("3000000");
    expect(moveLimit({ kind: "wallet_surplus", userName: "ada", suspenseHeld: "0" })).toBeNull();
    expect(moveLimit({ kind: "wallet_surplus", userName: "ada", suspenseHeld: null })).toBeNull();
    expect(moveLimit({ kind: "wallet_surplus", userName: null, suspenseHeld: "3000000" })).toBeNull();
    expect(moveLimit({ kind: "wallet_shortfall", userName: "ada", suspenseHeld: "3000000" })).toBeNull();
  });
});

describe("contactsConfirm", () => {
  it("says exactly which contacts the account ends up with, and names none it doesn't have", () => {
    const restore = contactsConfirm({ snapshotOf: "c0de1234-0000-7000-8000-000000000001" });
    expect(restore.title).toBe("Restore the contacts as they were before change c0de1234?");
    expect(restore.why).toBe("The account's contacts go back to how they were before change c0de1234. Every device is signed out, held recoveries end and the account is unfrozen.");
    const keep = contactsConfirm("current");
    expect(keep.title).toBe("Keep the contacts as they are now?");
    expect(keep.why).toBe("The account keeps the contacts it has now. Every device is signed out, held recoveries end and the account is unfrozen.");
    for (const c of [restore, keep]) expect(c.why).not.toMatch(/above/);
  });
});

describe("reverseOffered", () => {
  it("offers Reverse on an approved adjustment unless its case's suspense refuses it", () => {
    expect(reverseOffered({ status: "approved", template: "holder_surplus", reverseBlocked: null, liveReversal: null })).toBe(true);
    expect(reverseOffered({ status: "approved", template: "holder_surplus", reverseBlocked: "D-1001 holds only $6.00 there", liveReversal: null })).toBe(false);
    expect(reverseOffered({ status: "approved", template: "reverse", reverseBlocked: null, liveReversal: null })).toBe(false);
    expect(reverseOffered({ status: "proposed", template: "credit_user", reverseBlocked: null, liveReversal: null })).toBe(false);
  });

  it("offers no Reverse while a reversal is proposed or approved", () => {
    expect(reverseOffered({ status: "approved", template: "credit_user", reverseBlocked: null, liveReversal: "ADJ-1002" })).toBe(false);
  });
});

describe("caseTemplates", () => {
  it("offers no second Hold the surplus while the case holds one", () => {
    expect(caseTemplates({ kind: "wallet_surplus", heldSurplus: null })).toEqual(["credit_user", "holder_surplus"]);
    expect(caseTemplates({ kind: "wallet_surplus", heldSurplus: "ADJ-1001" })).toEqual(["credit_user"]);
    expect(caseTemplates({ kind: "wallet_shortfall", heldSurplus: null })).toEqual(["debit_user", "holder_loss"]);
  });
});
