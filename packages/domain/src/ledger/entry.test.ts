import { describe, expect, it } from "vitest";
import { usd } from "@settle/contracts";
import { depositEntry, displayBalance, draftEntry, EmptyEntryError, UnbalancedEntryError } from "./entry.js";
import { holder, userAvailable } from "./accounts.js";

const posting = (accountKey: string, amount: bigint) => ({ accountKey, amount });
const base = { kind: "adjustment" as const, idempotencyKey: "k", cause: {} };

describe("draftEntry", () => {
  it("throws UnbalancedEntryError when postings do not sum to zero", () => {
    expect(() => draftEntry({ ...base, postings: [posting("a", 5n), posting("b", -4n)] })).toThrow(UnbalancedEntryError);
  });
  it("throws EmptyEntryError for empty postings", () => {
    expect(() => draftEntry({ ...base, postings: [] })).toThrow(EmptyEntryError);
  });
  it("throws on a zero-amount posting", () => {
    expect(() => draftEntry({ ...base, postings: [posting("a", 0n), posting("b", 0n)] })).toThrow();
  });
  it("returns a balanced draft", () => {
    const d = { ...base, postings: [posting("a", 5n), posting("b", -5n)] };
    expect(draftEntry(d)).toEqual(d);
  });
});

describe("depositEntry", () => {
  const entry = depositEntry({
    userId: "u1",
    provider: "p",
    providerAccountId: "acc",
    asset: "USDC",
    chain: "base",
    txHash: "0xABC",
    logIndex: 3,
    amount: usd(400_000_000n),
  });
  it("keys by chain, lowercased txHash and logIndex", () => {
    expect(entry.idempotencyKey).toBe("deposit:base:0xabc:3");
    expect(entry.kind).toBe("deposit");
  });
  it("debits holder and credits user_available, summing to zero", () => {
    expect(entry.postings).toEqual([
      { accountKey: holder("p", "acc", "USDC"), amount: 400_000_000n },
      { accountKey: userAvailable("u1"), amount: -400_000_000n },
    ]);
    expect(entry.postings.reduce((s, p) => s + p.amount, 0n)).toBe(0n);
  });
  it("displays credit-normal balance as positive", () => {
    expect(displayBalance("user_available", -400_000_000n)).toBe(400_000_000n);
    expect(displayBalance("holder", 5n)).toBe(5n);
  });
});
