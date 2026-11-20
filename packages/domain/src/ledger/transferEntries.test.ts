import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { usd, type JournalDraft } from "@settle/contracts";
import { holder, settleNetworkCosts, userAvailable, userReserved } from "./accounts.js";
import { transferCompleteEntry, transferReleaseEntry, transferReserveEntry, transferSentEntry } from "./transferEntries.js";

const HOLDER = holder("p", "acc", "USDC");
const amountArb = fc.bigInt({ min: 1n, max: 10n ** 15n }).map(usd);
const bufferArb = fc.bigInt({ min: 1n, max: 10n ** 9n }).map(usd);
const feeArb = fc.bigInt({ min: 0n, max: 10n ** 10n }).map(usd);
const idArb = fc.uuid();
const userArb = fc.stringMatching(/^[a-z0-9]{1,12}$/);
const RUNS = { numRuns: 200 };

function apply(balances: Map<string, bigint>, d: JournalDraft): void {
  for (const p of d.postings) balances.set(p.accountKey, (balances.get(p.accountKey) ?? 0n) + p.amount);
}
const bal = (m: Map<string, bigint>, k: string): bigint => m.get(k) ?? 0n;

describe("transfer entries", () => {
  it("every transfer entry balances, has no zero postings and names its transfer", () => {
    fc.assert(
      fc.property(idArb, userArb, amountArb, bufferArb, feeArb, (transferId, userId, amount, buffer, actualFee) => {
        const entries = [
          transferReserveEntry({ transferId, userId, amount, buffer }),
          transferReleaseEntry({ transferId, userId, amount, buffer }),
          transferSentEntry({ transferId, userId, holderKey: HOLDER, amount }),
          transferCompleteEntry({ transferId, userId, holderKey: HOLDER, buffer, actualFee }),
        ];
        for (const e of entries) {
          expect(e.postings.reduce((s, p) => s + p.amount, 0n)).toBe(0n);
          expect(e.postings.every((p) => p.amount !== 0n)).toBe(true);
          expect(e.cause["transferId"]).toBe(transferId);
        }
      }),
      RUNS,
    );
  });

  it("reserve then release returns available and reserved to the start", () => {
    fc.assert(
      fc.property(idArb, userArb, amountArb, bufferArb, (transferId, userId, amount, buffer) => {
        const m = new Map<string, bigint>();
        apply(m, transferReserveEntry({ transferId, userId, amount, buffer }));
        expect(bal(m, userAvailable(userId))).toBe(amount + buffer); // credit-normal: a debit lowers it
        expect(bal(m, userReserved(userId))).toBe(-(amount + buffer));
        apply(m, transferReleaseEntry({ transferId, userId, amount, buffer }));
        expect(bal(m, userAvailable(userId))).toBe(0n);
        expect(bal(m, userReserved(userId))).toBe(0n);
      }),
      RUNS,
    );
  });

  it("reserve, sent, complete empties reserved; the user pays amount + min(fee, buffer); Settle pays the excess", () => {
    fc.assert(
      fc.property(idArb, userArb, amountArb, bufferArb, feeArb, (transferId, userId, amount, buffer, actualFee) => {
        const m = new Map<string, bigint>();
        apply(m, transferReserveEntry({ transferId, userId, amount, buffer }));
        apply(m, transferSentEntry({ transferId, userId, holderKey: HOLDER, amount }));
        apply(m, transferCompleteEntry({ transferId, userId, holderKey: HOLDER, buffer, actualFee }));
        const charged = actualFee < buffer ? actualFee : buffer;
        expect(bal(m, userReserved(userId))).toBe(0n);
        expect(bal(m, userAvailable(userId))).toBe(amount + charged); // net debit: what the user paid
        expect(bal(m, settleNetworkCosts())).toBe(actualFee - charged);
        expect(bal(m, HOLDER)).toBe(-(amount + actualFee)); // everything that left the wallet
      }),
      RUNS,
    );
  });
});

describe("transfer entry shapes", () => {
  it("reserve and release move amount + buffer between available and reserved under the D6 keys", () => {
    const r = transferReserveEntry({ transferId: "t1", userId: "u1", amount: usd(50n), buffer: usd(5n) });
    expect(r).toMatchObject({ kind: "transfer_reserve", idempotencyKey: "transfer:t1:reserve", cause: { transferId: "t1" } });
    expect(r.postings).toEqual([
      { accountKey: "user:u1:available", amount: 55n },
      { accountKey: "user:u1:reserved", amount: -55n },
    ]);
    const l = transferReleaseEntry({ transferId: "t1", userId: "u1", amount: usd(50n), buffer: usd(5n) });
    expect(l).toMatchObject({ kind: "transfer_release", idempotencyKey: "transfer:t1:release", cause: { transferId: "t1" } });
    expect(l.postings).toEqual([
      { accountKey: "user:u1:reserved", amount: 55n },
      { accountKey: "user:u1:available", amount: -55n },
    ]);
  });

  it("sent moves the principal from reserved to the holder", () => {
    const e = transferSentEntry({ transferId: "t1", userId: "u1", holderKey: HOLDER, amount: usd(50n) });
    expect(e).toMatchObject({ kind: "transfer_sent", idempotencyKey: "transfer:t1:sent", cause: { transferId: "t1" } });
    expect(e.postings).toEqual([
      { accountKey: "user:u1:reserved", amount: 50n },
      { accountKey: HOLDER, amount: -50n },
    ]);
  });

  it("complete with fee below buffer charges the fee and releases the rest", () => {
    const e = transferCompleteEntry({ transferId: "t1", userId: "u1", holderKey: HOLDER, buffer: usd(100_000n), actualFee: usd(60_000n) });
    expect(e).toMatchObject({ kind: "transfer_complete", idempotencyKey: "transfer:t1:complete", cause: { transferId: "t1" } });
    expect(e.postings).toEqual([
      { accountKey: "user:u1:reserved", amount: 60_000n },
      { accountKey: HOLDER, amount: -60_000n },
      { accountKey: "user:u1:reserved", amount: 40_000n },
      { accountKey: "user:u1:available", amount: -40_000n },
    ]);
  });

  it("complete with fee equal to buffer charges the buffer and releases nothing", () => {
    const e = transferCompleteEntry({ transferId: "t1", userId: "u1", holderKey: HOLDER, buffer: usd(100_000n), actualFee: usd(100_000n) });
    expect(e.postings).toEqual([
      { accountKey: "user:u1:reserved", amount: 100_000n },
      { accountKey: HOLDER, amount: -100_000n },
    ]);
  });

  it("complete with fee above buffer charges the buffer and posts the excess to network costs", () => {
    const e = transferCompleteEntry({ transferId: "t1", userId: "u1", holderKey: HOLDER, buffer: usd(100_000n), actualFee: usd(130_000n) });
    expect(e.postings).toEqual([
      { accountKey: "user:u1:reserved", amount: 100_000n },
      { accountKey: settleNetworkCosts(), amount: 30_000n },
      { accountKey: HOLDER, amount: -130_000n },
    ]);
    expect(settleNetworkCosts()).toBe("settle:network_costs");
  });

  it("complete with zero fee releases the whole buffer", () => {
    const e = transferCompleteEntry({ transferId: "t1", userId: "u1", holderKey: HOLDER, buffer: usd(100_000n), actualFee: usd(0n) });
    expect(e.postings).toEqual([
      { accountKey: "user:u1:reserved", amount: 100_000n },
      { accountKey: "user:u1:available", amount: -100_000n },
    ]);
  });

  it("rejects non-positive amounts and buffers, negative fees and bad segments", () => {
    expect(() => transferReserveEntry({ transferId: "t1", userId: "u1", amount: usd(0n), buffer: usd(1n) })).toThrow(RangeError);
    expect(() => transferReserveEntry({ transferId: "t1", userId: "u1", amount: usd(1n), buffer: usd(0n) })).toThrow(RangeError);
    expect(() => transferReleaseEntry({ transferId: "t1", userId: "u1", amount: usd(1n), buffer: usd(-1n) })).toThrow(RangeError);
    expect(() => transferSentEntry({ transferId: "t1", userId: "u1", holderKey: HOLDER, amount: usd(0n) })).toThrow(RangeError);
    expect(() => transferCompleteEntry({ transferId: "t1", userId: "u1", holderKey: HOLDER, buffer: usd(0n), actualFee: usd(1n) })).toThrow(RangeError);
    expect(() => transferCompleteEntry({ transferId: "t1", userId: "u1", holderKey: HOLDER, buffer: usd(1n), actualFee: usd(-1n) })).toThrow(RangeError);
    expect(() => transferReserveEntry({ transferId: "a:b", userId: "u1", amount: usd(1n), buffer: usd(1n) })).toThrow(RangeError);
    expect(() => transferSentEntry({ transferId: "t1", userId: "a:b", holderKey: HOLDER, amount: usd(1n) })).toThrow(RangeError);
  });
});
