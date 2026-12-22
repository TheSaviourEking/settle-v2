import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { usd, type JournalDraft } from "@settle/contracts";
import { externalFeeSweeps, settleFeeWallet, settleLosses, settleSuspense, userAvailable } from "./accounts.js";
import { adjustmentEntry, debitedUsers, needsOwner, reverseEntry, type AdjustmentSpec } from "./adjustmentEntries.js";

const HOLDER = "holder:pool:acc1:USDC";

describe("adjustmentEntry", () => {
  it("credit_user debits the holder and credits the user's available balance", () => {
    expect(
      adjustmentEntry({ template: "credit_user", userId: "u1", holderKey: HOLDER, amount: usd(75_000_000n) }, "a1"),
    ).toEqual({
      kind: "adjustment",
      idempotencyKey: "adjustment:a1",
      postings: [
        { accountKey: HOLDER, amount: 75_000_000n },
        { accountKey: userAvailable("u1"), amount: -75_000_000n },
      ],
      cause: { adjustmentId: "a1", template: "credit_user" },
    });
  });

  it("debit_user debits the user's available balance and credits the holder", () => {
    const d = adjustmentEntry({ template: "debit_user", userId: "u1", holderKey: HOLDER, amount: usd(5n) }, "a1");
    expect(d.postings).toEqual([
      { accountKey: userAvailable("u1"), amount: 5n },
      { accountKey: HOLDER, amount: -5n },
    ]);
  });

  it("holder_loss debits settle:losses and credits the holder", () => {
    const d = adjustmentEntry({ template: "holder_loss", holderKey: HOLDER, amount: usd(5n) }, "a1");
    expect(d.postings).toEqual([
      { accountKey: settleLosses(), amount: 5n },
      { accountKey: HOLDER, amount: -5n },
    ]);
  });

  it("holder_surplus debits the holder and credits settle:suspense", () => {
    const d = adjustmentEntry({ template: "holder_surplus", holderKey: HOLDER, amount: usd(5n) }, "a1");
    expect(d.postings).toEqual([
      { accountKey: HOLDER, amount: 5n },
      { accountKey: settleSuspense(), amount: -5n },
    ]);
  });

  it("suspense_to_user debits settle:suspense and credits the user's available balance", () => {
    const d = adjustmentEntry({ template: "suspense_to_user", userId: "u1", amount: usd(5n) }, "a1");
    expect(d.postings).toEqual([
      { accountKey: settleSuspense(), amount: 5n },
      { accountKey: userAvailable("u1"), amount: -5n },
    ]);
  });

  it("fee_wallet_sweep debits external:fee_sweeps and credits settle:fee_wallet", () => {
    const d = adjustmentEntry({ template: "fee_wallet_sweep", amount: usd(5n) }, "a1");
    expect(d.postings).toEqual([
      { accountKey: externalFeeSweeps(), amount: 5n },
      { accountKey: settleFeeWallet(), amount: -5n },
    ]);
  });

  it("rejects a non-positive amount", () => {
    expect(() => adjustmentEntry({ template: "fee_wallet_sweep", amount: usd(0n) }, "a1")).toThrow(RangeError);
    expect(() => adjustmentEntry({ template: "fee_wallet_sweep", amount: usd(-1n) }, "a1")).toThrow(RangeError);
  });

  it("rejects a holderKey that is not a holder account", () => {
    expect(() => adjustmentEntry({ template: "holder_loss", holderKey: "user:u1:available", amount: usd(1n) }, "a2")).toThrow(
      RangeError,
    );
    expect(() => adjustmentEntry({ template: "credit_user", userId: "u1", holderKey: "user:u1:available", amount: usd(1n) }, "a2")).toThrow(
      RangeError,
    );
  });
});

describe("reverseEntry", () => {
  it("negates every posting and records the reversed adjustment", () => {
    const r = reverseEntry(adjustmentEntry({ template: "fee_wallet_sweep", amount: usd(5n) }, "a3"), "a4");
    expect(r.postings).toEqual([
      { accountKey: externalFeeSweeps(), amount: -5n },
      { accountKey: settleFeeWallet(), amount: 5n },
    ]);
    expect(r.kind).toBe("adjustment");
    expect(r.idempotencyKey).toBe("adjustment:a4");
    expect(r.cause).toEqual({ adjustmentId: "a4", template: "reverse", reverses: "a3" });
  });
});

describe("debitedUsers", () => {
  const u = (template: "credit_user" | "debit_user") => adjustmentEntry({ template, userId: "u1", holderKey: HOLDER, amount: usd(7n) }, "a5");
  const toUser = adjustmentEntry({ template: "suspense_to_user", userId: "u1", amount: usd(9n) }, "a6");

  it("names each user whose available balance an entry debits, with the amount (P16)", () => {
    expect(debitedUsers(u("debit_user"))).toEqual([{ userId: "u1", amount: 7n }]);
    expect(debitedUsers(reverseEntry(u("credit_user"), "a7"))).toEqual([{ userId: "u1", amount: 7n }]);
    expect(debitedUsers(reverseEntry(toUser, "a8"))).toEqual([{ userId: "u1", amount: 9n }]);
  });

  it("is empty for an entry that debits no user's available balance", () => {
    expect(debitedUsers(u("credit_user"))).toEqual([]);
    expect(debitedUsers(toUser)).toEqual([]);
    expect(debitedUsers(reverseEntry(u("debit_user"), "a9"))).toEqual([]);
    for (const spec of [
      { template: "holder_loss", holderKey: HOLDER, amount: usd(1n) },
      { template: "holder_surplus", holderKey: HOLDER, amount: usd(1n) },
      { template: "fee_wallet_sweep", amount: usd(1n) },
    ] as const) {
      expect(debitedUsers(adjustmentEntry(spec, "b1"))).toEqual([]);
      expect(debitedUsers(reverseEntry(adjustmentEntry(spec, "b1"), "b2"))).toEqual([]);
    }
  });

  it("never names a reserved account", () => {
    expect(debitedUsers({ kind: "adjustment", idempotencyKey: "adjustment:x", cause: {}, postings: [{ accountKey: "user:u1:reserved", amount: 3n }, { accountKey: HOLDER, amount: -3n }] })).toEqual([]);
  });
});

describe("needsOwner", () => {
  it("is true at or above the owner threshold", () => {
    expect(needsOwner(usd(100_000_000n), usd(100_000_000n))).toBe(true);
    expect(needsOwner(usd(100_000_001n), usd(100_000_000n))).toBe(true);
    expect(needsOwner(usd(99_999_999n), usd(100_000_000n))).toBe(false);
  });
});

const specArb: fc.Arbitrary<AdjustmentSpec> = fc.oneof(
  fc.record({
    template: fc.constantFrom("credit_user" as const, "debit_user" as const),
    userId: fc.stringMatching(/^[a-z0-9]{1,12}$/),
    holderKey: fc.stringMatching(/^[a-z0-9]{1,12}$/).map((s) => `holder:${s}`),
    amount: fc.bigInt({ min: 1n, max: 10n ** 15n }).map(usd),
  }),
  fc.record({
    template: fc.constantFrom("holder_loss" as const, "holder_surplus" as const),
    holderKey: fc.stringMatching(/^[a-z0-9]{1,12}$/).map((s) => `holder:${s}`),
    amount: fc.bigInt({ min: 1n, max: 10n ** 15n }).map(usd),
  }),
  fc.record({
    template: fc.constant("suspense_to_user" as const),
    userId: fc.stringMatching(/^[a-z0-9]{1,12}$/),
    amount: fc.bigInt({ min: 1n, max: 10n ** 15n }).map(usd),
  }),
  fc.record({
    template: fc.constant("fee_wallet_sweep" as const),
    amount: fc.bigInt({ min: 1n, max: 10n ** 15n }).map(usd),
  }),
);

describe("adjustment templates (property)", () => {
  it("every template's entry balances and never touches a reserved account", () => {
    fc.assert(
      fc.property(specArb, fc.uuid(), (spec, id) => {
        const d: JournalDraft = adjustmentEntry(spec, id);
        const sum = d.postings.reduce((s, p) => s + p.amount, 0n);
        expect(sum).toBe(0n);
        expect(d.postings.every((p) => p.amount !== 0n)).toBe(true);
        expect(d.postings.some((p) => p.accountKey.startsWith("user:") && p.accountKey.endsWith(":reserved"))).toBe(false);
        expect(d.idempotencyKey).toBe(`adjustment:${id}`);
        expect(reverseEntry(d, `${id}-r`).postings.reduce((s, p) => s + p.amount, 0n)).toBe(0n);
      }),
      { numRuns: 200 },
    );
  });
});
