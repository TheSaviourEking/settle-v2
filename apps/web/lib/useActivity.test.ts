import { describe, expect, it } from "vitest";
import { balancesAfter, firstPaymentGate, hasHadFirstPayment, OPEN_WATCH_MS, reconcileOpen, retryDelay, type ActivityItem, type OpenWatch } from "./useActivity";

describe("retryDelay", () => {
  it("backs off 1 s, 2 s, 4 s and stops growing at 30 s", () => {
    expect([0, 1, 2, 3, 4].map(retryDelay)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    expect(retryDelay(5)).toBe(30_000);
    expect(retryDelay(50)).toBe(30_000);
  });
});

describe("balancesAfter", () => {
  const rx = (serial: string, amount: string) => ({ kind: "received" as const, serial, amount, createdAt: "2026-11-19T10:00:00.000Z" });
  const co = (serial: string, amount: string, status: "on_its_way" | "coming_back" | "back_in_balance") => ({ kind: "cash_out" as const, serial, amount, status, createdAt: "2026-11-19T10:00:00.000Z" });
  it("gives each received item the balance right after it, undoing a cash-out that left the balance", () => {
    // Oldest first: received 100, cash-out 30 (in flight), received 5. Balance now: 75.
    const out = balancesAfter([rx("A", "100000000"), co("C", "30000000", "on_its_way"), rx("B", "5000000")], 75_000_000n);
    expect(out.get("B")).toBe(75_000_000n);
    expect(out.get("A")).toBe(100_000_000n);
    expect(out.has("C")).toBe(false);
  });
  it("a cash-out coming back still holds the money, so it is undone going back like any in flight", () => {
    // Oldest first: received 100, cash-out 30 (coming back), received 5. Balance now: 75 (the 30 is still debited).
    const out = balancesAfter([rx("A", "100000000"), co("C", "30000000", "coming_back"), rx("B", "5000000")], 75_000_000n);
    expect(out.get("B")).toBe(75_000_000n);
    expect(out.get("A")).toBe(70_000_000n + 30_000_000n);
  });
  it("a cash-out that is back in the balance changes nothing going back", () => {
    const out = balancesAfter([rx("A", "100000000"), co("C", "30000000", "back_in_balance"), rx("B", "5000000")], 105_000_000n);
    expect(out.get("A")).toBe(100_000_000n);
  });
});

describe("reconcileOpen", () => {
  const item = (serial: string, status: "on_its_way" | "coming_back" | "arrived") => ({ kind: "cash_out" as const, serial, amount: "1", status, createdAt: "2026-11-19T10:00:00.000Z" });
  const watch = (...s: string[]): OpenWatch => new Map(s.map((x) => [x, { status: "on_its_way" as const, since: 0 }]));

  it("returns a changed status, keeps watching while open and stops once settled", () => {
    const open = watch("A", "B");
    expect(reconcileOpen(open, [item("A", "coming_back"), item("B", "on_its_way")], 1_000).map((i) => i.serial)).toEqual(["A"]);
    expect([...open.keys()]).toEqual(["A", "B"]);
    expect(reconcileOpen(open, [item("A", "arrived"), item("B", "on_its_way")], 2_000).map((i) => i.status)).toEqual(["arrived"]);
    expect([...open.keys()]).toEqual(["B"]);
  });
  it("drops one that fell out of the fetched window, so the polling can end", () => {
    const open = watch("A");
    expect(reconcileOpen(open, [], 1_000)).toEqual([]);
    expect(open.size).toBe(0);
  });
  it("gives up on one watched past the cap", () => {
    const open = watch("A");
    expect(reconcileOpen(open, [item("A", "arrived")], OPEN_WATCH_MS)).toEqual([]);
    expect(open.size).toBe(0);
  });
});

describe("hasHadFirstPayment", () => {
  const item = (kind: "received" | "cash_out" | "sent"): ActivityItem => ({ kind, serial: "STL-AAAA-0001", amount: "1000000", createdAt: "2026-11-20T10:00:00Z" });
  it("is false for a new account and true once money has come in", () => {
    expect(hasHadFirstPayment([], "0")).toBe(false);
    expect(hasHadFirstPayment([item("received")], "1000000")).toBe(true);
    expect(hasHadFirstPayment([item("sent")], "0")).toBe(false);
    expect(hasHadFirstPayment([item("cash_out")], "5000000")).toBe(true);
  });
});

describe("firstPaymentGate", () => {
  const me = { username: "ada", displayName: "Ada", balance: "0", walletStatus: "ready" as const };
  it("is not shown while anything is still loading", () => {
    expect(firstPaymentGate(undefined, undefined)).toBe(false);
    expect(firstPaymentGate(me, undefined)).toBe(false);
    expect(firstPaymentGate(undefined, [])).toBe(false);
  });
  it("is shown only for a loaded account that has had no payment", () => {
    expect(firstPaymentGate(me, [])).toBe(true);
    expect(firstPaymentGate({ ...me, balance: "1000000" }, [])).toBe(false);
  });
});
