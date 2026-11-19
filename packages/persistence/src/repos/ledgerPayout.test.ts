import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { usd } from "@settle/contracts";
import { holder, payoutCompleteEntry, payoutReserveEntry, userAvailable, userReserved } from "@settle/domain";
import { useTestDb } from "../test/harness.js";

const ctx = useTestDb();

describe("LedgerRepo payout entries", () => {
  it("the same cause posted twice is a no-op", async () => {
    const { uow } = ctx;
    let n = 0; // the DB persists across runs: a repeated generated id with a new amount is a legitimate conflict
    await fc.assert(
      fc.asyncProperty(fc.uuid(), fc.bigInt({ min: 1n, max: 10n ** 15n }), async (generated, amount) => {
        const payoutId = `${generated}-${n}`;
        n += 1;
        const userId = `u${n}`; // per-run user so balances start at zero
        const draft = payoutReserveEntry({ payoutId, userId, amount: usd(amount) });
        await uow.run(async (r) => {
          await r.ledger.ensureAccount(userAvailable(userId), "user_available");
          await r.ledger.ensureAccount(userReserved(userId), "user_reserved");
        });
        const first = await uow.run((r) => r.ledger.post(draft));
        const second = await uow.run((r) => r.ledger.post(draft));
        expect(first.created).toBe(true);
        expect(second.created).toBe(false);
        expect(second.entryId).toBe(first.entryId);
        await uow.run(async (r) => {
          expect(await r.ledger.balance(userReserved(userId))).toBe(amount);
          expect(await r.ledger.balance(userAvailable(userId))).toBe(-amount);
        });
      }),
      { numRuns: 25 },
    );
  });

  it("accepts the settle_fee_wallet account kind as debit-normal", async () => {
    const { uow } = ctx;
    const userId = `fee-user-${Date.now()}`;
    const holderKey = holder("p", `acc-${userId}`, "USDC");
    const fee = 250n;
    await uow.run(async (r) => {
      await r.ledger.ensureAccount("settle:fee_wallet", "settle_fee_wallet");
      await r.ledger.ensureAccount("settle:fees", "settle_fees");
      await r.ledger.ensureAccount(userReserved(userId), "user_reserved");
      await r.ledger.ensureAccount(holderKey, "holder");
    });
    // The DB persists across runs, so assert on the delta this entry causes.
    const before = await uow.run((r) => r.ledger.balance("settle:fee_wallet"));
    await uow.run((r) =>
      r.ledger.post(
        payoutCompleteEntry({ payoutId: `fee-${userId}`, userId, holderKey, amount: usd(1000n), feeUsd: usd(fee) }),
      ),
    );
    const after = await uow.run((r) => r.ledger.balance("settle:fee_wallet"));
    expect(after - before).toBe(fee); // debit-normal: a debit increases the balance
    expect(after).toBeGreaterThan(0n);
  });
});
