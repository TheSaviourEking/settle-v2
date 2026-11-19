import { describe, expect, it } from "vitest";
import { balancesAfter, retryDelay } from "./useActivity";

describe("retryDelay", () => {
  it("backs off 1 s, 2 s, 4 s and stops growing at 30 s", () => {
    expect([0, 1, 2, 3, 4].map(retryDelay)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    expect(retryDelay(5)).toBe(30_000);
    expect(retryDelay(50)).toBe(30_000);
  });
});

describe("balancesAfter", () => {
  const rx = (serial: string, amount: string) => ({ kind: "received" as const, serial, amount, createdAt: "2026-11-19T10:00:00.000Z" });
  const co = (serial: string, amount: string, status: "on_its_way" | "back_in_balance") => ({ kind: "cash_out" as const, serial, amount, status, createdAt: "2026-11-19T10:00:00.000Z" });
  it("gives each received item the balance right after it, undoing a cash-out that left the balance", () => {
    // Oldest first: received 100, cash-out 30 (in flight), received 5. Balance now: 75.
    const out = balancesAfter([rx("A", "100000000"), co("C", "30000000", "on_its_way"), rx("B", "5000000")], 75_000_000n);
    expect(out.get("B")).toBe(75_000_000n);
    expect(out.get("A")).toBe(100_000_000n);
    expect(out.has("C")).toBe(false);
  });
  it("a cash-out that is back in the balance changes nothing going back", () => {
    const out = balancesAfter([rx("A", "100000000"), co("C", "30000000", "back_in_balance"), rx("B", "5000000")], 105_000_000n);
    expect(out.get("A")).toBe(100_000_000n);
  });
});
