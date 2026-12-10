import { resolveFunding } from "@settle/application";
import { usd } from "@settle/contracts";
import { FixedClock, memoryStore } from "@settle/fakes";
import { beforeEach, describe, expect, it } from "vitest";
import { runOutboxOnce } from "../loops/outbox.js";
import { createPayoutPoll } from "../loops/payoutPoll.js";
import { dbNow, outboxRows, useWorker } from "../testing/harness.js";
import { balances, entryKinds, msgFor, payout, payoutDeps, payoutFakes, seedConfig, seedPayout, type PayoutFakes } from "../testing/payouts.js";
import type { UnitOfWork } from "@settle/ports";
import type { WorkerDeps } from "../types.js";
import { payoutFund } from "./payoutFund.js";
import { payoutInitiate } from "./payoutInitiate.js";

const h = useWorker();
let clock: FixedClock;

beforeEach(async () => {
  // Database time, so messages the clock dates are due to the outbox claim (which uses database time), however far
  // the host's clock is ahead of the database's.
  clock = new FixedClock(await dbNow(h));
  await seedConfig(h);
});

async function initiated(deps: WorkerDeps, payoutId: string): Promise<void> {
  expect(await payoutInitiate(deps, msgFor("payout.initiate", payoutId))).toEqual({ do: "complete" });
  expect((await payout(h, payoutId)).state).toBe("initiated");
}

/** Resolves once `n` callers have arrived (later callers pass straight through), or after `ms` for a caller still waiting. */
function rendezvous(n: number, ms: number): () => Promise<void> {
  let arrived = 0;
  const waiting: Array<() => void> = [];
  return () =>
    new Promise<void>((done) => {
      arrived += 1;
      if (arrived >= n) {
        for (const release of waiting.splice(0)) release();
        done();
        return;
      }
      const timer = setTimeout(done, ms);
      waiting.push(() => (clearTimeout(timer), done()));
    });
}

const resolve = async (deps: WorkerDeps, payoutId: string) => resolveFunding(deps, await payout(h, payoutId));
const transfersTo = async (fakes: PayoutFakes, address: string) => {
  const r = await fakes.chain.transfersTo("base", [address], 0n);
  if (r.kind !== "ok") throw new Error("chain lookup failed");
  return r.value.transfers;
};

describe("payout.fund", () => {
  it("funds once: commits funding with the scan block, transfers the deposit amount, records the transfer", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    await fakes.chain.setHead(500n);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await initiated(deps, p.payoutId);
    const fundJobs = await outboxRows(h, "payout.fund");
    expect(fundJobs.map((r) => r.key)).toEqual([p.payoutId]);

    expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
    const after = await payout(h, p.payoutId);
    expect(after.state).toBe("funded");
    expect(fakes.transfers).toEqual([{ to: after.depositAddress, amount: p.amount }]);
    // A margin below the head read before the transfer, so a reorg cannot hide the transfer from the scan.
    expect(after.fundingFromBlock).toBe(500n - 12n);
    expect(after.transferTxHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(after.transferRef).toMatch(/^fake-transfer-/);
    expect(after.fundedAt).toEqual(clock.now());
    expect(await balances(h, p.userId)).toEqual({ available: 50_000_000n, reserved: 50_000_000n });
    const events = await h.t.owner<{ to_state: string; at: Date }[]>`select to_state, at from payout_events where payout_id = ${p.payoutId} order by at, id`;
    expect(events.map((e) => e.to_state)).toEqual(["reserved", "initiated", "funding", "funded"]);
    for (const e of events) expect(e.at).toEqual(clock.now());
  });

  it("a stale funding payout is never re-funded", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    // The money moves, then the handler dies before it can record anything.
    fakes.afterTransfer = async () => {
      throw new Error("worker died mid-call");
    };

    await runOutboxOnce(deps); // payout.initiate
    expect((await payout(h, p.payoutId)).state).toBe("initiated");
    await runOutboxOnce(deps); // payout.fund: throws, and with maxAttempts 1 it is dead at once
    expect((await outboxRows(h, "payout.fund")).map((r) => r.status)).toEqual(["dead"]);
    expect((await payout(h, p.payoutId)).state).toBe("funding");
    // Dead after funding began: the stale sweep owns it, nobody is alerted.
    expect(h.logs.filter((l) => l.event === "payout.needs_review")).toEqual([]);
    expect(fakes.transfers).toHaveLength(1);

    // A duplicate delivery of the job, before or after the sweep, never sends again.
    fakes.afterTransfer = null;
    expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
    expect(await resolve(deps, p.payoutId)).toBe("unchanged"); // not stale yet
    expect((await payout(h, p.payoutId)).state).toBe("funding");

    clock.advance(121_000);
    await resolve(deps, p.payoutId); // one poll
    expect((await payout(h, p.payoutId)).state).toBe("funding_unknown");
    expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });

    await resolve(deps, p.payoutId); // the provider saw the deposit
    const resolved = await payout(h, p.payoutId);
    expect(["funded", "processing"]).toContain(resolved.state);
    expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
    expect(fakes.transfers).toHaveLength(1);
    expect(await transfersTo(fakes, resolved.depositAddress ?? "")).toHaveLength(1);
    // Money left: the reserve is still held and never released.
    expect(await balances(h, p.userId)).toEqual({ available: 50_000_000n, reserved: 50_000_000n });
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
  });

  it("a fund job that dies while the payout is still initiated alerts a person once, with no money effect", async () => {
    const fakes = payoutFakes(clock);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await initiated(payoutDeps(h, clock, fakes), p.payoutId);
    // The chain head read hangs past the handler timeout: dead at once (maxAttempts 1), nothing committed.
    const hanging = { ...fakes.chain, head: () => new Promise<never>(() => {}) };
    const deps = payoutDeps(h, clock, fakes, { observer: hanging, handlerTimeoutMs: 50 });
    h.logs.length = 0;
    await runOutboxOnce(deps);
    expect((await outboxRows(h, "payout.fund")).map((r) => r.status)).toEqual(["dead"]);
    expect((await payout(h, p.payoutId)).state).toBe("initiated");
    expect(h.logs.filter((l) => l.event === "payout.needs_review")).toEqual([{ event: "payout.needs_review", payoutId: p.payoutId }]);
    const flagged = await h.t.owner<{ to_state: string }[]>`select to_state from payout_events where payout_id = ${p.payoutId} and event->>'t' = 'review_flagged'`;
    expect(flagged.map((f) => f.to_state)).toEqual(["initiated"]);
    expect(fakes.transfers).toEqual([]);
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
  });

  it("funding_unknown with a chain transfer resolves to funded", async () => {
    // The provider never reports the deposit (its own store): the chain alone must decide.
    const fakes = payoutFakes(clock, { offrampStore: memoryStore() });
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.77" }); // .77: the transfer moves money, then answers unknown
    await initiated(deps, p.payoutId);
    await payoutFund(deps, msgFor("payout.fund", p.payoutId));
    expect((await payout(h, p.payoutId)).state).toBe("funding_unknown");

    await resolve(deps, p.payoutId);
    const after = await payout(h, p.payoutId);
    expect(after.state).toBe("funded");
    expect(after.providerStatus).toBe("awaiting_deposit");
    // Even long after the window, a funded payout is never released.
    clock.advance(2 * 3_600_000);
    expect(await resolve(deps, p.payoutId)).toBe("skipped");
    expect((await payout(h, p.payoutId)).state).toBe("funded");
    expect(fakes.transfers).toHaveLength(1);
    expect(await balances(h, p.userId)).toEqual({ available: 49_230_000n, reserved: 50_770_000n });
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
    expect(await outboxRows(h, "notify.cashout")).toEqual([]);
  });

  it("funding_unknown with an unconfirmed chain transfer waits for confirmations", async () => {
    const fakes = payoutFakes(clock, { offrampStore: memoryStore() });
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.78" }); // .78: unknown, nothing moved
    await initiated(deps, p.payoutId);
    await payoutFund(deps, msgFor("payout.fund", p.payoutId));
    const before = await payout(h, p.payoutId);
    expect(before.state).toBe("funding_unknown");
    // A transfer to the deposit address lands late, with too few confirmations, after the window closed.
    await fakes.chain.emit({ to: before.depositAddress ?? "", amount: p.amount });
    clock.advance(3_601_000);
    await resolve(deps, p.payoutId);
    expect((await payout(h, p.payoutId)).state).toBe("funding_unknown");
  });

  it("a confirmed transfer smaller than the deposit is no conclusion: neither funded nor released", async () => {
    const fakes = payoutFakes(clock, { offrampStore: memoryStore() });
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.78" }); // .78: unknown, nothing moved
    await initiated(deps, p.payoutId);
    await payoutFund(deps, msgFor("payout.fund", p.payoutId));
    const before = await payout(h, p.payoutId);
    expect(before.state).toBe("funding_unknown");
    const to = before.depositAddress ?? "";
    // Anyone can send dust to the deposit address.
    const dust = await fakes.chain.emit({ to, amount: usd(1_000_000n) });
    await fakes.chain.confirm(dust.txHash, 12);
    clock.advance(3_601_000); // window and grace closed
    await resolve(deps, p.payoutId);
    expect((await payout(h, p.payoutId)).state).toBe("funding_unknown");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
    // A transfer of the full deposit amount is the evidence.
    const full = await fakes.chain.emit({ to, amount: p.amount });
    await fakes.chain.confirm(full.txHash, 12);
    await resolve(deps, p.payoutId);
    expect((await payout(h, p.payoutId)).state).toBe("funded");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
  });

  it("funding_unknown with no transfer after the window releases the reserve", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.78" }); // .78: unknown, nothing moved
    await initiated(deps, p.payoutId);
    await payoutFund(deps, msgFor("payout.fund", p.payoutId));
    expect((await payout(h, p.payoutId)).state).toBe("funding_unknown");

    // The deposit window (30 min) plus grace (1800 s) is still open: nothing is concluded.
    clock.advance(3_600_000);
    await resolve(deps, p.payoutId);
    expect((await payout(h, p.payoutId)).state).toBe("funding_unknown");
    expect(await balances(h, p.userId)).toEqual({ available: 49_220_000n, reserved: 50_780_000n });

    clock.advance(1_000);
    await resolve(deps, p.payoutId);
    const after = await payout(h, p.payoutId);
    expect(after.state).toBe("failed");
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_release", "payout_reserve"]);
    expect((await outboxRows(h, "notify.cashout")).map((r) => r.key)).toEqual([`${p.payoutId}:returned:release`]);
    expect(fakes.transfers).toHaveLength(1);
    // Resolving again changes nothing: the release is posted once.
    expect(await resolve(deps, p.payoutId)).toBe("skipped");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_release", "payout_reserve"]);
  });

  it("PAYOUT_NOT_FOUND alone never releases the reserve", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.78" });
    await initiated(deps, p.payoutId);
    await payoutFund(deps, msgFor("payout.fund", p.payoutId));
    expect((await payout(h, p.payoutId)).state).toBe("funding_unknown");
    // An offramp that does not know the payout answers rejected(PAYOUT_NOT_FOUND).
    const forgetful = payoutFakes(clock, { offrampStore: memoryStore() });
    clock.advance(4 * 3_600_000);
    expect(await resolve({ ...deps, offramp: forgetful.offramp }, p.payoutId)).toBe("unchanged");
    expect((await payout(h, p.payoutId)).state).toBe("funding_unknown");
    expect(await balances(h, p.userId)).toEqual({ available: 49_220_000n, reserved: 50_780_000n });
  });

  it("two payout.fund handlers racing on one payout make exactly one transfer", async () => {
    const fakes = payoutFakes(clock);
    const base = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await initiated(base, p.payoutId);
    // Both handlers read the payout as `initiated` and only then try to advance it: one advance wins.
    const meet = rendezvous(2, 2_000);
    const uow: UnitOfWork = {
      run: (fn) =>
        base.uow.run((r) =>
          fn({ ...r, payouts: { ...r.payouts, advance: async (...a: Parameters<typeof r.payouts.advance>) => (await meet(), r.payouts.advance(...a)) } }),
        ),
    };
    const deps = { ...base, uow };
    const results = await Promise.all([1, 2].map(() => payoutFund(deps, msgFor("payout.fund", p.payoutId))));
    expect(results).toEqual([{ do: "complete" }, { do: "complete" }]);
    expect(fakes.transfers).toHaveLength(1);
    expect((await payout(h, p.payoutId)).state).toBe("funded");
    const funding = await h.t.owner`select 1 from payout_events where payout_id = ${p.payoutId} and to_state = 'funding'`;
    expect(funding).toHaveLength(1);
  });

  it("a payout.fund for a payout already failed or funded makes no transfer", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const drifted = await seedPayout(h, clock, { amount: "50.88" }); // drift: failed at initiate
    await payoutInitiate(deps, msgFor("payout.initiate", drifted.payoutId));
    expect((await payout(h, drifted.payoutId)).state).toBe("failed");
    expect(await payoutFund(deps, msgFor("payout.fund", drifted.payoutId))).toEqual({ do: "complete" });
    expect(fakes.transfers).toHaveLength(0);

    const funded = await seedPayout(h, clock, { amount: "20.00" });
    await initiated(deps, funded.payoutId);
    await payoutFund(deps, msgFor("payout.fund", funded.payoutId));
    expect((await payout(h, funded.payoutId)).state).toBe("funded");
    expect(await payoutFund(deps, msgFor("payout.fund", funded.payoutId))).toEqual({ do: "complete" });
    expect(fakes.transfers).toHaveLength(1);
  });

  it("a rejected transfer fails the payout and releases the reserve", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await initiated(deps, p.payoutId);
    fakes.afterTransfer = async () => ({ kind: "rejected", code: "INSUFFICIENT_FUNDS", message: "x" });
    await payoutFund(deps, msgFor("payout.fund", p.payoutId));
    expect((await payout(h, p.payoutId)).state).toBe("failed");
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    expect((await outboxRows(h, "notify.cashout")).map((r) => r.key)).toEqual([`${p.payoutId}:returned:release`]);
  });

  it("a deposit that has expired, or expires within 5 minutes, is never funded and stays initiated", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await initiated(deps, p.payoutId);
    const { depositExpiresAt } = await payout(h, p.payoutId);
    if (!depositExpiresAt) throw new Error("no deposit expiry");

    clock.advance(depositExpiresAt.getTime() - 5 * 60_000 - clock.now().getTime()); // exactly 5 minutes left
    expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
    expect(await payout(h, p.payoutId)).toMatchObject({ state: "initiated", stateVersion: 1, fundingFromBlock: null });
    clock.advance(10 * 60_000); // expired
    expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
    expect((await payout(h, p.payoutId)).state).toBe("initiated");
    expect(fakes.transfers).toEqual([]);
    expect(await balances(h, p.userId)).toEqual({ available: 50_000_000n, reserved: 50_000_000n });
  });

  it("a deposit that expires while the job reads the chain head is not funded", async () => {
    const fakes = payoutFakes(clock);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await initiated(payoutDeps(h, clock, fakes), p.payoutId);
    const { depositExpiresAt } = await payout(h, p.payoutId);
    if (!depositExpiresAt) throw new Error("no deposit expiry");
    clock.advance(depositExpiresAt.getTime() - 6 * 60_000 - clock.now().getTime()); // still fundable when the job starts
    const slowHead = { ...fakes.chain, head: async (c: "base") => (clock.advance(2 * 60_000), fakes.chain.head(c)) };
    const deps = payoutDeps(h, clock, fakes, { observer: slowHead });
    expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
    expect((await payout(h, p.payoutId)).state).toBe("initiated");
    expect(fakes.transfers).toEqual([]);
  });

  describe("a frozen or locked account (D9): the money never leaves", () => {
    const MIN = 60_000;
    const held = (payoutId: string) => h.logs.filter((l) => l.event.startsWith("payout.fund_held") && l["payoutId"] === payoutId);

    it("frozen: no transfer, the payout stays initiated and the reserve held; unfrozen by ops, it funds", async () => {
      const fakes = payoutFakes(clock);
      const deps = payoutDeps(h, clock, fakes);
      const p = await seedPayout(h, clock, { amount: "50.00" });
      await initiated(deps, p.payoutId);
      const before = await balances(h, p.userId);
      await h.t.owner`update users set frozen_at = ${clock.now()} where id = ${p.userId}`;
      expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "defer", delayMs: MIN });
      expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "defer", delayMs: MIN });
      expect(fakes.transfers).toEqual([]);
      expect(await payout(h, p.payoutId)).toMatchObject({ state: "initiated", stateVersion: 1, fundingFromBlock: null });
      expect(await balances(h, p.userId)).toEqual(before);
      expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
      expect(held(p.payoutId)).toEqual([
        { event: "payout.fund_held_first", payoutId: p.payoutId, block: "ACCOUNT_FROZEN" },
        { event: "payout.fund_held", payoutId: p.payoutId, block: "ACCOUNT_FROZEN" },
      ]);

      await h.t.owner`update users set frozen_at = null where id = ${p.userId}`;
      expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
      expect((await payout(h, p.payoutId)).state).toBe("funded");
      expect(fakes.transfers).toHaveLength(1);
    });

    it("locked with a time inside the deposit window: held until it, then it funds", async () => {
      const fakes = payoutFakes(clock);
      const deps = payoutDeps(h, clock, fakes);
      const p = await seedPayout(h, clock, { amount: "50.00" });
      await initiated(deps, p.payoutId);
      await h.t.owner`update users set money_out_locked_until = ${new Date(clock.now().getTime() + 10 * MIN)} where id = ${p.userId}`;
      expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "defer", delayMs: 10 * MIN });
      expect(fakes.transfers).toEqual([]);
      expect((await payout(h, p.payoutId)).state).toBe("initiated");
      expect(held(p.payoutId)).toEqual([{ event: "payout.fund_held_first", payoutId: p.payoutId, block: "MONEY_OUT_LOCKED" }]);

      clock.advance(10 * MIN);
      expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
      expect((await payout(h, p.payoutId)).state).toBe("funded");
      expect(fakes.transfers).toHaveLength(1);
    });

    it("locked past the deposit window: never funded, and the poll releases the reserve at expiry", async () => {
      const fakes = payoutFakes(clock);
      const deps = payoutDeps(h, clock, fakes);
      const poll = createPayoutPoll(deps);
      const p = await seedPayout(h, clock, { amount: "50.00" });
      await initiated(deps, p.payoutId);
      const { depositExpiresAt } = await payout(h, p.payoutId);
      if (!depositExpiresAt) throw new Error("no deposit expiry");
      await h.t.owner`update users set money_out_locked_until = ${new Date(clock.now().getTime() + 2 * 60 * MIN)} where id = ${p.userId}`;
      // Held no later than the last moment it could still be funded, never past the window.
      const lastChance = depositExpiresAt.getTime() - 5 * MIN - clock.now().getTime();
      expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "defer", delayMs: lastChance });
      clock.advance(lastChance);
      // Too late now, even if the lock had lifted: the job ends and the payout stays initiated.
      expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
      expect(fakes.transfers).toEqual([]);
      expect((await payout(h, p.payoutId)).state).toBe("initiated");

      await fakes.offramp.setStatus(p.payoutId, "failed"); // the provider expired the deposit
      clock.advance(depositExpiresAt.getTime() + 1_800_000 + 1_000 - clock.now().getTime()); // window plus grace closed
      await poll();
      expect((await payout(h, p.payoutId)).state).toBe("failed");
      expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
      expect(await entryKinds(h, p.payoutId)).toEqual(["payout_release", "payout_reserve"]);
      expect(fakes.transfers).toEqual([]);
    });
  });

  it("the transfer's network fee is posted once, from the transfer response", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await initiated(deps, p.payoutId);
    fakes.afterTransfer = async (out) => (out.kind === "ok" ? { kind: "ok", value: { ...out.value, feeUsd: usd(12_000n) } } : out);
    await payoutFund(deps, msgFor("payout.fund", p.payoutId));
    expect(await entryKinds(h, p.payoutId)).toEqual(["network_cost", "payout_reserve"]);
  });
});
