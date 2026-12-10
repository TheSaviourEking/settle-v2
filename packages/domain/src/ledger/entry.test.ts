import { describe, expect, it } from "vitest";
import { usd } from "@settle/contracts";
import { depositEntry, displayBalance, draftEntry, EmptyEntryError, UnbalancedEntryError } from "./entry.js";
import { holder, userAvailable, userReserved } from "./accounts.js";

const HASH = "0x" + "ab".repeat(32);
const HASH_UPPER = "0x" + "AB".repeat(32);
const SOL = "5".repeat(64);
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
    txHash: HASH_UPPER,
    logIndex: 3,
    amount: usd(400_000_000n),
  });
  it("keys by chain, lowercased txHash and logIndex", () => {
    expect(entry.idempotencyKey).toBe(`deposit:base:${HASH}:3`);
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

describe("deposit validation", () => {
  const args = {
    userId: "u1", provider: "p", providerAccountId: "acc", asset: "USDC" as const,
    chain: "base" as const, txHash: HASH, logIndex: 0, amount: usd(1n),
  };
  it("rejects zero and negative amounts", () => {
    expect(() => depositEntry({ ...args, amount: usd(-1n) })).toThrow(RangeError);
    expect(() => depositEntry({ ...args, amount: usd(0n) })).toThrow(RangeError);
  });
  it("rejects bad log indexes", () => {
    for (const logIndex of [-1, 1.5, Number.NaN]) {
      expect(() => depositEntry({ ...args, logIndex })).toThrow(RangeError);
    }
  });
  it("rejects empty or colon-containing segments", () => {
    expect(() => depositEntry({ ...args, userId: "" })).toThrow(RangeError);
    expect(() => depositEntry({ ...args, userId: "a:b" })).toThrow(RangeError);
    expect(() => depositEntry({ ...args, provider: "p:a" })).toThrow(RangeError);
    expect(() => depositEntry({ ...args, providerAccountId: "" })).toThrow(RangeError);
  });
  it("validates EVM tx hashes after lowercasing", () => {
    expect(() => depositEntry({ ...args, txHash: "0xABC" })).toThrow(RangeError);
    expect(() => depositEntry({ ...args, txHash: "0x" + "g".repeat(64) })).toThrow(RangeError);
  });
  it("keeps solana signatures case-sensitive and validates base58", () => {
    const sig = "aB".repeat(32);
    const e = depositEntry({ ...args, chain: "solana", txHash: sig });
    expect(e.idempotencyKey).toBe(`deposit:solana:${sig}:0`);
    expect(() => depositEntry({ ...args, chain: "solana", txHash: "0".repeat(64) })).toThrow(RangeError);
    expect(() => depositEntry({ ...args, chain: "solana", txHash: "short" })).toThrow(RangeError);
    expect(depositEntry({ ...args, chain: "solana", txHash: SOL }).idempotencyKey).toContain(SOL);
  });
});

describe("key builders", () => {
  it("reject empty or colon segments", () => {
    expect(() => userAvailable("")).toThrow(RangeError);
    expect(() => userAvailable("a:b")).toThrow(RangeError);
    expect(() => userReserved("a:b")).toThrow(RangeError);
    expect(() => holder("p", "a:b", "USDC")).toThrow(RangeError);
    expect(() => holder("p:a", "b", "USDC")).toThrow(RangeError);
    expect(() => holder("", "b", "USDC")).toThrow(RangeError);
  });
});

describe("Phase 6 accounts", () => {
  it("settle_losses is debit-normal, settle_suspense credit-normal, and the keys are fixed", async () => {
    const a = await import("./accounts.js");
    expect(a.normalSide("settle_losses")).toBe("debit");
    expect(a.normalSide("settle_suspense")).toBe("credit");
    expect([a.settleSuspense(), a.settleLosses(), a.externalFeeSweeps()]).toEqual(["settle:suspense", "settle:losses", "external:fee_sweeps"]);
  });
});
