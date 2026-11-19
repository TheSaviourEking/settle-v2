import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { usd, type JournalDraft } from "@settle/contracts";
import { holder, settleFeeWallet, settleNetworkCosts, settleFees, userAvailable, userReserved } from "./accounts.js";
import {
  networkCostEntry,
  payoutCompleteEntry,
  payoutLateSentEntry,
  payoutReleaseEntry,
  payoutReserveEntry,
  payoutSentEntry,
} from "./payoutEntries.js";

const HOLDER = holder("p", "acc", "USDC");
const amountArb = fc.bigInt({ min: 1n, max: 10n ** 15n }).map(usd);
const idArb = fc.uuid();
const userArb = fc.stringMatching(/^[a-z0-9]{1,12}$/);
const RUNS = { numRuns: 200 };

function apply(balances: Map<string, bigint>, d: JournalDraft): void {
  for (const p of d.postings) balances.set(p.accountKey, (balances.get(p.accountKey) ?? 0n) + p.amount);
}
const bal = (m: Map<string, bigint>, k: string): bigint => m.get(k) ?? 0n;

describe("payout entries", () => {
  it("every payout entry balances", () => {
    fc.assert(
      fc.property(idArb, userArb, amountArb, fc.bigInt({ min: 0n, max: 10n ** 12n }), (payoutId, userId, amount, fee) => {
        const entries = [
          payoutReserveEntry({ payoutId, userId, amount }),
          payoutReleaseEntry({ payoutId, userId, amount }),
          payoutSentEntry({ payoutId, userId, holderKey: HOLDER, amount }),
          payoutCompleteEntry({ payoutId, userId, holderKey: HOLDER, amount, feeUsd: usd(fee) }),
          networkCostEntry({ payoutId, holderKey: HOLDER, feeUsd: usd(amount) }),
        ];
        for (const e of entries) {
          expect(e.postings.reduce((s, p) => s + p.amount, 0n)).toBe(0n);
          expect(e.postings.every((p) => p.amount !== 0n)).toBe(true);
          expect(e.cause["payoutId"]).toBe(payoutId);
        }
      }),
      RUNS,
    );
  });

  it("reserve then release returns both accounts to the start", () => {
    fc.assert(
      fc.property(idArb, userArb, amountArb, (payoutId, userId, amount) => {
        const m = new Map<string, bigint>();
        apply(m, payoutReserveEntry({ payoutId, userId, amount }));
        expect(bal(m, userReserved(userId))).toBe(-amount); // credit-normal: raw sum is -amount
        expect(bal(m, userAvailable(userId))).toBe(amount);
        apply(m, payoutReleaseEntry({ payoutId, userId, amount }));
        expect(bal(m, userReserved(userId))).toBe(0n);
        expect(bal(m, userAvailable(userId))).toBe(0n);
      }),
      RUNS,
    );
  });

  it("reserve then complete leaves reserved at zero", () => {
    fc.assert(
      fc.property(idArb, userArb, amountArb, fc.bigInt({ min: 0n, max: 10n ** 12n }), (payoutId, userId, amount, fee) => {
        const m = new Map<string, bigint>();
        apply(m, payoutReserveEntry({ payoutId, userId, amount }));
        apply(m, payoutCompleteEntry({ payoutId, userId, holderKey: HOLDER, amount, feeUsd: usd(fee) }));
        expect(bal(m, userReserved(userId))).toBe(0n);
        expect(bal(m, settleFees())).toBe(-fee);
        expect(bal(m, settleFeeWallet())).toBe(fee);
        expect(bal(m, HOLDER)).toBe(-amount);
      }),
      RUNS,
    );
  });
});

describe("payout entry shapes", () => {
  it("reserve and release use the documented keys and sides", () => {
    const r = payoutReserveEntry({ payoutId: "p1", userId: "u1", amount: usd(5n) });
    expect(r).toMatchObject({ kind: "payout_reserve", idempotencyKey: "payout:p1:reserve" });
    expect(r.postings).toEqual([
      { accountKey: "user:u1:available", amount: 5n },
      { accountKey: "user:u1:reserved", amount: -5n },
    ]);
    const l = payoutReleaseEntry({ payoutId: "p1", userId: "u1", amount: usd(5n) });
    expect(l).toMatchObject({ kind: "payout_release", idempotencyKey: "payout:p1:release" });
    expect(l.postings).toEqual([
      { accountKey: "user:u1:reserved", amount: 5n },
      { accountKey: "user:u1:available", amount: -5n },
    ]);
  });

  it("late sent debits available and credits the holder (the money left after its reserve was released)", () => {
    const e = payoutLateSentEntry({ payoutId: "p1", userId: "u1", holderKey: HOLDER, amount: usd(7n) });
    expect(e).toMatchObject({ kind: "payout_late_sent", idempotencyKey: "payout:p1:late_sent", cause: { payoutId: "p1" } });
    expect(e.postings).toEqual([
      { accountKey: "user:u1:available", amount: 7n },
      { accountKey: HOLDER, amount: -7n },
    ]);
    expect(() => payoutLateSentEntry({ payoutId: "p1", userId: "u1", holderKey: HOLDER, amount: usd(0n) })).toThrow(RangeError);
  });

  it("sent debits reserved and credits the holder", () => {
    const e = payoutSentEntry({ payoutId: "p1", userId: "u1", holderKey: HOLDER, amount: usd(7n) });
    expect(e).toMatchObject({ kind: "payout_sent", idempotencyKey: "payout:p1:sent" });
    expect(e.postings).toEqual([
      { accountKey: "user:u1:reserved", amount: 7n },
      { accountKey: HOLDER, amount: -7n },
    ]);
  });

  it("complete posts the four D8 postings, or two when the fee is zero", () => {
    const e = payoutCompleteEntry({ payoutId: "p1", userId: "u1", holderKey: HOLDER, amount: usd(100n), feeUsd: usd(3n) });
    expect(e).toMatchObject({ kind: "payout_complete", idempotencyKey: "payout:p1:complete" });
    expect(e.postings).toEqual([
      { accountKey: "user:u1:reserved", amount: 100n },
      { accountKey: HOLDER, amount: -100n },
      { accountKey: "settle:fee_wallet", amount: 3n },
      { accountKey: "settle:fees", amount: -3n },
    ]);
    const z = payoutCompleteEntry({ payoutId: "p1", userId: "u1", holderKey: HOLDER, amount: usd(100n), feeUsd: usd(0n) });
    expect(z.postings).toHaveLength(2);
  });

  it("network cost debits network costs and credits the holder", () => {
    const e = networkCostEntry({ payoutId: "p1", holderKey: HOLDER, feeUsd: usd(2n) });
    expect(e).toMatchObject({ kind: "network_cost", idempotencyKey: "payout:p1:network_fee" });
    expect(e.postings).toEqual([
      { accountKey: settleNetworkCosts(), amount: 2n },
      { accountKey: HOLDER, amount: -2n },
    ]);
  });

  it("rejects non-positive amounts, negative fees and bad segments", () => {
    expect(() => payoutReserveEntry({ payoutId: "p1", userId: "u1", amount: usd(0n) })).toThrow(RangeError);
    expect(() => payoutCompleteEntry({ payoutId: "p1", userId: "u1", holderKey: HOLDER, amount: usd(1n), feeUsd: usd(-1n) })).toThrow(RangeError);
    expect(() => networkCostEntry({ payoutId: "p1", holderKey: HOLDER, feeUsd: usd(0n) })).toThrow(RangeError);
    expect(() => payoutReserveEntry({ payoutId: "a:b", userId: "u1", amount: usd(1n) })).toThrow(RangeError);
  });
});
