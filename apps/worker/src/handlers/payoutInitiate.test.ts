import { unknown } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import type { OfframpProvider, UnitOfWork } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { dbNow, outboxRows, useWorker } from "../testing/harness.js";
import {
  ACCOUNT_NAME,
  ACCOUNT_NUMBER,
  balances,
  entryKinds,
  msgFor,
  payout,
  payoutDeps,
  payoutFakes,
  seedConfig,
  seedPayout,
  seedPhase4Config,
  setFlags,
} from "../testing/payouts.js";
import { getPayout } from "@settle/application";
import { payoutFund } from "./payoutFund.js";
import { payoutInitiate, payoutInitiateDead, PAYOUT_INITIATE_MAX_ATTEMPTS } from "./payoutInitiate.js";

const h = useWorker();
let clock: FixedClock;

beforeEach(async () => {
  // Database time: messages the clock dates are due to the outbox claim, which uses database time.
  clock = new FixedClock(await dbNow(h));
});

type InitiateInput = Parameters<OfframpProvider["initiate"]>[0];

describe("payout.initiate", () => {
  it("initiates with the payout's own terms (D14), stores the deposit and enqueues payout.fund", async () => {
    await seedConfig(h);
    const fakes = payoutFakes(clock);
    const seen: InitiateInput[] = [];
    const offramp: OfframpProvider = { ...fakes.offramp, initiate: (i) => (seen.push(i), fakes.offramp.initiate(i)) };
    const deps = payoutDeps(h, clock, fakes, { offramp, feeRecipient: "0x00000000000000000000000000000000000fee12" });
    const p = await seedPayout(h, clock, { amount: "50.00" });

    expect(await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId))).toEqual({ do: "complete" });
    expect(seen).toEqual([
      {
        payoutId: p.payoutId,
        amount: p.amount,
        asset: "base:usdc",
        feeBps: 80,
        feeRecipient: "0x00000000000000000000000000000000000fee12",
        refundAddress: p.address,
        beneficiary: { bankCode: "058", accountNumber: ACCOUNT_NUMBER, accountName: ACCOUNT_NAME },
        senderName: ACCOUNT_NAME,
        narration: p.serial,
        purpose: "own_account",
        funding: { mode: "deposit_address" },
      },
    ]);
    const after = await payout(h, p.payoutId);
    const [view] = await fakes.offramp.views();
    expect(after).toMatchObject({
      state: "initiated",
      providerStatus: "awaiting_deposit",
      depositAddress: view?.view.deposit?.address,
      depositAmountUsd: p.amount,
      depositExpiresAt: view?.view.deposit?.expiresAt,
      initiatedAt: clock.now(),
      updatedAt: clock.now(),
      fundingMode: "deposit_address",
    });
    expect((await outboxRows(h, "payout.fund")).map((r) => r.key)).toEqual([p.payoutId]);
    // The account number is opened for the provider only: never logged.
    expect(JSON.stringify(h.logs)).not.toContain(ACCOUNT_NUMBER);
    // A repeat delivery does nothing more.
    expect(await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId))).toEqual({ do: "complete" });
    expect(seen).toHaveLength(1);
  });

  it("a payout made under a risk version from before migration 0026 still reads and initiates (I1)", async () => {
    await seedPhase4Config(h);
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    const stored = await h.t.owner<{ value: Record<string, unknown> }[]>`select value from config_versions where kind = 'risk_settings' and version = 1`;
    expect(stored[0]?.value).not.toHaveProperty("recoveryHoldSeconds");
    expect((await payout(h, p.payoutId)).riskVersion).toBe(1);

    const read = await getPayout(deps, p.userId, p.payoutId);
    expect(read).toMatchObject({ kind: "ok", value: { id: p.payoutId, serial: p.serial } });
    expect(await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId))).toEqual({ do: "complete" });
    expect(await payout(h, p.payoutId)).toMatchObject({ state: "initiated" });
  });

  it("drift past tolerance cancels before funding", async () => {
    await seedConfig(h);
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.88" }); // .88: the provider pays 1% less than quoted
    await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
    expect((await payout(h, p.payoutId)).state).toBe("failed");
    expect(await outboxRows(h, "payout.fund")).toEqual([]);
    expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
    expect(fakes.transfers).toEqual([]);
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_release", "payout_reserve"]);
    expect((await outboxRows(h, "notify.cashout")).map((r) => r.key)).toEqual([`${p.payoutId}:returned:release`]);
  });

  it("initiate retried after unknown creates one provider payment", async () => {
    await seedConfig(h);
    const fakes = payoutFakes(clock);
    let calls = 0;
    // The first call reaches the provider, but the answer is lost.
    const offramp: OfframpProvider = {
      ...fakes.offramp,
      initiate: async (i) => {
        calls++;
        const r = await fakes.offramp.initiate(i);
        return calls === 1 ? unknown("timed out") : r;
      },
    };
    const deps = payoutDeps(h, clock, fakes, { offramp });
    const p = await seedPayout(h, clock, { amount: "50.00" });

    const first = await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
    expect(first).toMatchObject({ do: "fail", maxAttempts: PAYOUT_INITIATE_MAX_ATTEMPTS });
    expect(PAYOUT_INITIATE_MAX_ATTEMPTS).toBe(10);
    expect((await payout(h, p.payoutId)).state).toBe("reserved");

    expect(await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId))).toEqual({ do: "complete" });
    expect((await payout(h, p.payoutId)).state).toBe("initiated");
    expect(calls).toBe(2);
    expect(await fakes.offramp.count()).toBe(1);
  });

  // The adapter maps a genuine decline (initiate refused, status "not found") to PAYOUT_DECLINED:
  // packages/adapter-onswitch/src/offramp.test.ts pins that half; this pins what the worker does with it.
  it("a definitive rejection fails the payout and releases the reserve", async () => {
    await seedConfig(h);
    const fakes = payoutFakes(clock);
    const offramp: OfframpProvider = { ...fakes.offramp, initiate: async () => ({ kind: "rejected", code: "PAYOUT_DECLINED", message: "declined" }) };
    const deps = payoutDeps(h, clock, fakes, { offramp });
    const p = await seedPayout(h, clock, { amount: "50.00" });
    expect(await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId))).toEqual({ do: "complete" });
    const after = await payout(h, p.payoutId);
    expect(after.state).toBe("failed");
    expect(after.failureReason).toBe("initiate_rejected:PAYOUT_DECLINED");
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    expect((await outboxRows(h, "notify.cashout")).map((r) => r.key)).toEqual([`${p.payoutId}:returned:release`]);
  });

  for (const mode of ["deposit_address", "from_account"] as const) {
    it(`an auth refusal (PROVIDER_REJECTED) is no answer and never releases (${mode})`, async () => {
      await seedConfig(h, { offrampFromAccount: mode === "from_account" });
      const fakes = payoutFakes(clock);
      const offramp: OfframpProvider = { ...fakes.offramp, initiate: async () => ({ kind: "rejected", code: "PROVIDER_REJECTED", message: "bad key" }) };
      const deps = payoutDeps(h, clock, fakes, { offramp });
      const p = await seedPayout(h, clock, { amount: "50.00", fundingMode: mode });
      expect(await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId))).toMatchObject({ do: "fail", maxAttempts: PAYOUT_INITIATE_MAX_ATTEMPTS });
      expect((await payout(h, p.payoutId)).state).toBe("reserved");
      expect(await balances(h, p.userId)).toEqual({ available: 50_000_000n, reserved: 50_000_000n });
    });
  }

  it("from_account: a rejection after an attempt that may have reached the provider goes to review, never a release", async () => {
    await seedConfig(h, { offrampFromAccount: true });
    const fakes = payoutFakes(clock);
    let calls = 0;
    // Attempt 1 creates the payment and the answer is lost; attempt 2 is refused.
    const offramp: OfframpProvider = {
      ...fakes.offramp,
      initiate: async (i) => (++calls === 1 ? (await fakes.offramp.initiate(i), unknown("timed out")) : { kind: "rejected", code: "PAYOUT_DECLINED", message: "no" }),
    };
    const deps = payoutDeps(h, clock, fakes, { offramp });
    const p = await seedPayout(h, clock, { amount: "50.00", fundingMode: "from_account" });
    expect(await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId))).toMatchObject({ do: "fail" });
    expect(await payoutInitiate(deps, { ...msgFor("payout.initiate", p.payoutId), attempts: 1 })).toEqual({ do: "complete" });
    expect((await payout(h, p.payoutId)).state).toBe("needs_review");
    expect(await balances(h, p.userId)).toEqual({ available: 50_000_000n, reserved: 50_000_000n });
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
  });

  it("from_account: a first-attempt rejection also goes to review (attempt counts do not survive a crash mid-call)", async () => {
    await seedConfig(h, { offrampFromAccount: true });
    const fakes = payoutFakes(clock);
    const offramp: OfframpProvider = { ...fakes.offramp, initiate: async () => ({ kind: "rejected", code: "PAYOUT_DECLINED", message: "no" }) };
    const deps = payoutDeps(h, clock, fakes, { offramp });
    const p = await seedPayout(h, clock, { amount: "50.00", fundingMode: "from_account" });
    await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
    expect((await payout(h, p.payoutId)).state).toBe("needs_review");
    expect(await balances(h, p.userId)).toEqual({ available: 50_000_000n, reserved: 50_000_000n });
  });

  for (const mode of ["deposit_address", "from_account"] as const) {
    it(`a bank account that is no longer usable: ${mode === "from_account" ? "review, reserve held" : "failed, reserve released"} (${mode})`, async () => {
      await seedConfig(h, { offrampFromAccount: mode === "from_account" });
      const fakes = payoutFakes(clock);
      const deps = payoutDeps(h, clock, fakes);
      const p = await seedPayout(h, clock, { amount: "50.00", fundingMode: mode });
      await h.t.owner`update bank_accounts set verified = false where user_id = ${p.userId}`;
      await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
      const after = await payout(h, p.payoutId);
      expect(after.state).toBe(mode === "from_account" ? "needs_review" : "failed");
      expect(await balances(h, p.userId)).toEqual(mode === "from_account" ? { available: 50_000_000n, reserved: 50_000_000n } : { available: 100_000_000n, reserved: 0n });
      expect(await fakes.offramp.count()).toBe(0);
    });
  }

  it("a dead payout.initiate leaves the payout for review with the reserve held", async () => {
    await seedConfig(h);
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await payoutInitiateDead(deps, msgFor("payout.initiate", p.payoutId));
    expect((await payout(h, p.payoutId)).state).toBe("needs_review");
    expect(await balances(h, p.userId)).toEqual({ available: 50_000_000n, reserved: 50_000_000n });
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
    // The harness log is shared by the whole file: this payout's alert, carrying its id and nothing else.
    expect(h.logs.filter((l) => l.event === "payout.needs_review" && l["payoutId"] === p.payoutId)).toEqual([{ event: "payout.needs_review", payoutId: p.payoutId }]);
  });

  it("paused defers initiate but not tracking", async () => {
    await seedConfig(h);
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const started = await seedPayout(h, clock, { amount: "20.00" });
    await payoutInitiate(deps, msgFor("payout.initiate", started.payoutId));
    expect((await payout(h, started.payoutId)).state).toBe("initiated");
    const queued = await seedPayout(h, clock, { amount: "30.00" });
    await setFlags(h, 2, { payoutsPaused: true, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }, new Date(clock.now().getTime() - 1_000));

    expect(await payoutInitiate(deps, msgFor("payout.initiate", queued.payoutId))).toEqual({ do: "defer", delayMs: 60_000 });
    expect((await payout(h, queued.payoutId)).state).toBe("reserved");
    expect(await fakes.offramp.count()).toBe(1);
    // The payout already with the provider keeps going.
    expect(await payoutFund(deps, msgFor("payout.fund", started.payoutId))).toEqual({ do: "complete" });
    expect((await payout(h, started.payoutId)).state).toBe("funded");

    await setFlags(h, 3, { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }, new Date(clock.now().getTime() - 500));
    expect(await payoutInitiate(deps, msgFor("payout.initiate", queued.payoutId))).toEqual({ do: "complete" });
    expect((await payout(h, queued.payoutId)).state).toBe("initiated");
  });

  it("a frozen or locked account holds a reserved payout: no provider call, the reserve stays (D9)", async () => {
    await seedConfig(h);
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "20.00" });
    const before = await balances(h, p.userId);
    // Frozen after the confirm: held on the normal backoff, for as long as the freeze lasts.
    await h.t.owner`update users set frozen_at = ${clock.now()} where id = ${p.userId}`;
    expect(await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId))).toEqual({ do: "defer", delayMs: 60_000 });
    // Locked with a time: held until it.
    await h.t.owner`update users set frozen_at = null, money_out_locked_until = ${new Date(clock.now().getTime() + 3_600_000)} where id = ${p.userId}`;
    expect(await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId))).toEqual({ do: "defer", delayMs: 3_600_000 });
    expect(await fakes.offramp.count()).toBe(0);
    expect((await payout(h, p.payoutId)).state).toBe("reserved");
    expect(await balances(h, p.userId)).toEqual(before);
    // The first hold warns (ops sees it); later looks are info.
    expect(h.logs.filter((l) => l.event.startsWith("payout.initiate_held") && l["payoutId"] === p.payoutId)).toEqual([
      { event: "payout.initiate_held_first", payoutId: p.payoutId, block: "ACCOUNT_FROZEN" },
      { event: "payout.initiate_held", payoutId: p.payoutId, block: "MONEY_OUT_LOCKED" },
    ]);
    // Unlocked by ops (as the owner): the job goes on.
    await h.t.owner`update users set money_out_locked_until = null where id = ${p.userId}`;
    expect(await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId))).toEqual({ do: "complete" });
    expect((await payout(h, p.payoutId)).state).toBe("initiated");
  });

  it("a freeze that lands after the pre-check, before the provider call, still holds a from_account payout (D9)", async () => {
    await seedConfig(h, { offrampFromAccount: true });
    const fakes = payoutFakes(clock);
    const base = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.00", fundingMode: "from_account" });
    const before = await balances(h, p.userId);
    // Frozen by ops (as the owner) while the job is reading the bank account, after its first look at the block.
    const uow: UnitOfWork = {
      run: (fn) =>
        base.uow.run((r) =>
          fn({
            ...r,
            accounts: {
              ...r.accounts,
              bankAccountForPayout: async (...a: Parameters<typeof r.accounts.bankAccountForPayout>) => {
                await h.t.owner`update users set frozen_at = ${clock.now()} where id = ${p.userId}`;
                return r.accounts.bankAccountForPayout(...a);
              },
            },
          }),
        ),
    };
    expect(await payoutInitiate({ ...base, uow }, msgFor("payout.initiate", p.payoutId))).toEqual({ do: "defer", delayMs: 60_000 });
    expect(await fakes.offramp.count()).toBe(0);
    expect((await payout(h, p.payoutId)).state).toBe("reserved");
    expect(await balances(h, p.userId)).toEqual(before);
  });

  it("from_account mode skips the transfer", async () => {
    await seedConfig(h, { offrampFromAccount: true });
    const fakes = payoutFakes(clock);
    const seen: InitiateInput[] = [];
    const offramp: OfframpProvider = { ...fakes.offramp, initiate: (i) => (seen.push(i), fakes.offramp.initiate(i)) };
    const deps = payoutDeps(h, clock, fakes, { offramp });
    const p = await seedPayout(h, clock, { amount: "50.00", fundingMode: "from_account" });
    await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
    expect(seen[0]?.funding).toEqual({ mode: "from_account", providerAccountId: p.providerAccountId });
    const after = await payout(h, p.payoutId);
    expect(after.state).toBe("funded");
    expect(after.fundedAt).toEqual(clock.now());
    expect(await outboxRows(h, "payout.fund")).toEqual([]);
    expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
    expect(fakes.transfers).toEqual([]);
    expect(await balances(h, p.userId)).toEqual({ available: 50_000_000n, reserved: 50_000_000n });
  });

  it("from_account drift goes to review, never a release: the provider may already be moving the money", async () => {
    await seedConfig(h, { offrampFromAccount: true });
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.88", fundingMode: "from_account" });
    await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
    expect((await payout(h, p.payoutId)).state).toBe("needs_review");
    expect(await balances(h, p.userId)).toEqual({ available: 49_120_000n, reserved: 50_880_000n });
  });
});
