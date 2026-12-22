import { newId } from "@settle/contracts";
import { FixedClock, memoryStore } from "@settle/fakes";
import type { OutboxMessage } from "@settle/persistence";
import { beforeEach, describe, expect, it } from "vitest";
import { depositHint } from "../handlers/depositHint.js";
import { notifyCashout } from "../handlers/notifyCashout.js";
import { payoutFund } from "../handlers/payoutFund.js";
import { payoutInitiate } from "../handlers/payoutInitiate.js";
import { outboxRows, useWorker } from "../testing/harness.js";
import { balances, entryKinds, msgFor, payout, payoutDeps, payoutFakes, seedConfig, seedPayout, type PayoutFakes } from "../testing/payouts.js";
import type { WorkerDeps } from "../types.js";
import { createWorker } from "../worker.js";
import { createPayoutPoll } from "./payoutPoll.js";
import { watchLateFunding } from "@settle/application";
import type { UnitOfWork } from "@settle/ports";

const h = useWorker();
let clock: FixedClock;
const HOURS_48 = 48 * 3_600_000;

beforeEach(async () => {
  clock = new FixedClock(new Date());
  await seedConfig(h);
});

const hintMsg = (txHash: string, at: Date): OutboxMessage => ({
  id: newId(),
  topic: "deposit.hint",
  key: `hook:base:${txHash}`,
  payload: { chain: "base", txHash, firstSeenAt: at.toISOString() },
  attempts: 0,
});

/** Delivers every queued cash-out email, oldest first, through the real handler. */
async function sendCashoutMail(deps: WorkerDeps): Promise<void> {
  const rows = await h.t.owner<{ key: string; payload: unknown }[]>`select key, payload from outbox where topic = 'notify.cashout' order by created_at, id`;
  for (const r of rows) await notifyCashout(deps, { id: newId(), topic: "notify.cashout", key: r.key, payload: r.payload, attempts: 0 });
}

const reviewAlerts = (payoutId: string) => h.logs.filter((l) => l.event === "payout.needs_review" && l["payoutId"] === payoutId);
const flags = async (payoutId: string) =>
  (await h.t.owner<{ to_state: string }[]>`select to_state from payout_events where payout_id = ${payoutId} and event->>'t' = 'review_flagged'`).map((r) => r.to_state);

async function toFundingUnknown(deps: WorkerDeps, amount = "50.78") {
  const p = await seedPayout(h, clock, { amount }); // .78: the transfer answers unknown and moves nothing
  await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
  await payoutFund(deps, msgFor("payout.fund", p.payoutId));
  expect((await payout(h, p.payoutId)).state).toBe("funding_unknown");
  return p;
}

async function confirmed(fakes: PayoutFakes, to: string, amount: bigint, from?: string) {
  const t = await fakes.chain.emit({ to, amount: amount as never, ...(from ? { from } : {}) });
  await fakes.chain.confirm(t.txHash, 12);
  return t;
}

describe("payout poll", () => {
  it("slow notice is sent once after 120 seconds", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await seedPayout(h, clock, { amount: "50.00" }); // stays reserved: nothing else moves it
    const done = await seedPayout(h, clock, { amount: "20.00" });
    await h.t.owner`update payouts set state = 'completed' where id = ${done.payoutId}`;

    clock.advance(120_000);
    await poll();
    expect(await outboxRows(h, "notify.cashout")).toEqual([]);
    clock.advance(1_000);
    await poll();
    await poll();
    expect((await outboxRows(h, "notify.cashout")).map((r) => r.key)).toEqual([`${p.payoutId}:slow`]);
    expect((await payout(h, p.payoutId)).slowNotifiedAt).toEqual(clock.now());

    expect(await notifyCashout(deps, { id: newId(), topic: "notify.cashout", key: `${p.payoutId}:slow`, payload: { payoutId: p.payoutId, kind: "slow" }, attempts: 0 })).toEqual({ do: "complete" });
    const sent = (await h.notifier.sent()).filter((m) => m.to === p.email);
    expect(sent).toEqual([{ channel: "email", to: p.email, template: "cashout_slow", data: { ngnNet: "70,270.30", bank: "GTBank", last4: "6789", startedAt: expect.any(String) } }]);
  });

  it("beats the payouts heartbeat (worker health), which the api's readyz does not require", async () => {
    const worker = createWorker(h.deps({ clock, outboxIntervalMs: 10, pollIntervalMs: 10, payoutPollIntervalMs: 10, retentionIntervalMs: 3_600_000 }));
    try {
      for (let i = 0; i < 200; i++) {
        const rows = await h.t.owner<{ name: string }[]>`select name from worker_heartbeats where name = 'payouts'`;
        if (rows.length > 0) break;
        await new Promise((r) => setTimeout(r, 10));
      }
    } finally {
      await worker.stop();
    }
    expect(await h.t.owner`select name from worker_heartbeats where name = 'payouts'`).toHaveLength(1);
    expect(worker.health.status()).toEqual({ ok: true, stale: [] });
    clock.advance(10 * 60_000);
    expect(worker.health.status().stale).toContain("payouts");
  });

  it("an initiated deposit-address payout never funded is tracked once its window closes, and released on a provider failure", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId)); // the fund job never runs
    const { depositExpiresAt } = await payout(h, p.payoutId);
    if (!depositExpiresAt) throw new Error("no deposit expiry");
    await fakes.offramp.setStatus(p.payoutId, "failed"); // the provider expired the deposit

    // Window plus grace (1800 s) still open: the poll leaves it to its own fund job.
    clock.advance(depositExpiresAt.getTime() + 1_800_000 - clock.now().getTime());
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("initiated");

    clock.advance(1_000);
    await poll();
    expect(await payout(h, p.payoutId)).toMatchObject({ state: "failed", providerStatus: "failed" });
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_release", "payout_reserve"]);
    expect((await outboxRows(h, "notify.cashout")).map((r) => r.key)).toContain(`${p.payoutId}:returned:release`);
    // A fund job delivered now does nothing.
    expect(await payoutFund(deps, msgFor("payout.fund", p.payoutId))).toEqual({ do: "complete" });
    expect(fakes.transfers).toEqual([]);
  });

  it("an initiated deposit-address payout past its window still awaiting the deposit is not released", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
    clock.advance(2 * 3_600_000);
    await poll();
    expect(await payout(h, p.payoutId)).toMatchObject({ state: "initiated", providerStatus: "awaiting_deposit" });
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
  });

  it("funding_unknown for more than 48 h is flagged for review once, with no state or money change", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await toFundingUnknown(deps);
    // From here the provider answers PAYOUT_NOT_FOUND, which never resolves anything.
    const forgetful = payoutFakes(clock, { offrampStore: memoryStore() });
    const poll = createPayoutPoll({ ...deps, offramp: forgetful.offramp });
    clock.advance(HOURS_48);
    await poll();
    expect(reviewAlerts(p.payoutId)).toEqual([]);
    clock.advance(1_000);
    await poll();
    await poll();
    expect(reviewAlerts(p.payoutId)).toEqual([{ event: "payout.needs_review", payoutId: p.payoutId }]);
    expect(await flags(p.payoutId)).toEqual(["funding_unknown"]);
    expect((await payout(h, p.payoutId)).state).toBe("funding_unknown");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
  });

  it("a funded payout whose status reads keep failing is flagged for review at 48 h, once", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
    await payoutFund(deps, msgFor("payout.fund", p.payoutId));
    expect((await payout(h, p.payoutId)).state).toBe("funded");
    // From here every status read is refused (PAYOUT_NOT_FOUND): nothing moves it on.
    const forgetful = payoutFakes(clock, { offrampStore: memoryStore() });
    const poll = createPayoutPoll({ ...deps, offramp: forgetful.offramp });
    clock.advance(HOURS_48);
    await poll();
    expect(reviewAlerts(p.payoutId)).toEqual([]);
    clock.advance(1_000);
    await poll();
    await poll();
    expect(reviewAlerts(p.payoutId)).toEqual([{ event: "payout.needs_review", payoutId: p.payoutId }]);
    expect(await flags(p.payoutId)).toEqual(["funded"]);
    expect((await payout(h, p.payoutId)).state).toBe("funded");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
  });

  it("initiated and processing payouts stuck for more than 48 h are flagged once each", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const waiting = await seedPayout(h, clock, { amount: "50.00" });
    await payoutInitiate(deps, msgFor("payout.initiate", waiting.payoutId)); // awaiting its deposit, never funded
    const paying = await seedPayout(h, clock, { amount: "20.00" });
    await payoutInitiate(deps, msgFor("payout.initiate", paying.payoutId));
    await payoutFund(deps, msgFor("payout.fund", paying.payoutId));
    await fakes.offramp.setStatus(paying.payoutId, "scheduled");
    await createPayoutPoll(deps)();
    expect((await payout(h, paying.payoutId)).state).toBe("processing");
    const forgetful = payoutFakes(clock, { offrampStore: memoryStore() });
    const poll = createPayoutPoll({ ...deps, offramp: forgetful.offramp });
    clock.advance(HOURS_48 + 1_000);
    await poll();
    await poll();
    expect(await flags(waiting.payoutId)).toEqual(["initiated"]);
    expect(await flags(paying.payoutId)).toEqual(["processing"]);
    expect(reviewAlerts(waiting.payoutId)).toHaveLength(1);
    expect(reviewAlerts(paying.payoutId)).toHaveLength(1);
  });

  it("a payout held by a frozen owner for more than 1 h is flagged for review once, with no state or money change (D9)", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const queued = await seedPayout(h, clock, { amount: "50.00" }); // frozen before initiate: stays reserved
    const waiting = await seedPayout(h, clock, { amount: "20.00" }); // frozen after initiate: never funded
    const free = await seedPayout(h, clock, { amount: "10.00" }); // not frozen, never initiated
    expect(new Set([queued.userId, waiting.userId, free.userId]).size).toBe(3);
    await payoutInitiate(deps, msgFor("payout.initiate", waiting.payoutId));
    await h.t.owner`update users set frozen_at = ${clock.now()} where id in ${h.t.owner([queued.userId, waiting.userId])}`;
    expect(await payoutInitiate(deps, msgFor("payout.initiate", queued.payoutId))).toMatchObject({ do: "defer" });
    expect(await payoutFund(deps, msgFor("payout.fund", waiting.payoutId))).toMatchObject({ do: "defer" });
    const before = await Promise.all([queued, waiting].map((p) => balances(h, p.userId)));

    clock.advance(3_600_000);
    await poll();
    expect(reviewAlerts(queued.payoutId)).toEqual([]);
    expect(reviewAlerts(waiting.payoutId)).toEqual([]);
    clock.advance(1_000);
    await poll();
    await poll();
    expect(reviewAlerts(queued.payoutId)).toEqual([{ event: "payout.needs_review", payoutId: queued.payoutId }]);
    expect(reviewAlerts(waiting.payoutId)).toEqual([{ event: "payout.needs_review", payoutId: waiting.payoutId }]);
    expect(reviewAlerts(free.payoutId)).toEqual([]);
    expect(await flags(queued.payoutId)).toEqual(["reserved"]);
    expect(await flags(waiting.payoutId)).toEqual(["initiated"]);
    expect((await payout(h, queued.payoutId)).state).toBe("reserved");
    expect((await payout(h, waiting.payoutId)).state).toBe("initiated");
    expect(await Promise.all([queued, waiting].map((p) => balances(h, p.userId)))).toEqual(before);
    expect(fakes.transfers).toEqual([]);
  });

  it("returning with nothing back for more than 48 h is flagged for review once", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await seedPayout(h, clock, { amount: "50.00" });
    await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
    await payoutFund(deps, msgFor("payout.fund", p.payoutId));
    await fakes.offramp.setStatus(p.payoutId, "failed");
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("returning");
    clock.advance(HOURS_48 + 1_000);
    await poll();
    await poll();
    expect(reviewAlerts(p.payoutId)).toEqual([{ event: "payout.needs_review", payoutId: p.payoutId }]);
    expect(await flags(p.payoutId)).toEqual(["returning"]);
    expect((await payout(h, p.payoutId)).state).toBe("returning");
  });

  it("late funding watch: released as unseen, then a late confirmed transfer and the refund credit available exactly once", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await toFundingUnknown(deps);
    const { depositAddress } = await payout(h, p.payoutId);
    if (!depositAddress) throw new Error("no deposit address");

    clock.advance(3_601_000); // deposit window and grace closed, nothing on chain
    await poll();
    expect(await payout(h, p.payoutId)).toMatchObject({ state: "failed", failureReason: "funding_unseen" });
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    await poll(); // scans, finds nothing
    expect((await payout(h, p.payoutId)).state).toBe("failed");

    // The "unknown" transfer is broadcast late after all and lands at the deposit address.
    const late = await fakes.chain.emit({ to: depositAddress, from: p.address, amount: p.amount });
    await fakes.chain.confirm(late.txHash, 11);
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("failed"); // not confirmed yet
    await fakes.chain.confirm(late.txHash, 12);
    h.logs.length = 0;
    await poll();
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("returning");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_late_sent", "payout_release", "payout_reserve"]);
    expect(reviewAlerts(p.payoutId)).toEqual([{ event: "payout.needs_review", payoutId: p.payoutId }]);
    expect(await balances(h, p.userId)).toEqual({ available: 49_220_000n, reserved: 0n });

    // The provider refunds the late deposit to the user's own address.
    const refund = await confirmed(fakes, p.address, p.amount);
    await depositHint(deps, hintMsg(refund.txHash, clock.now()));
    expect((await payout(h, p.payoutId)).state).toBe("returned");
    // Credited exactly once overall: the user has what they started with.
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    expect(await outboxRows(h, "notify.payment_received")).toEqual([]);
    expect((await outboxRows(h, "notify.cashout")).map((r) => r.key).filter((k) => k.includes(":returned"))).toEqual([
      `${p.payoutId}:returned:release`,
      `${p.payoutId}:returned:refund`,
    ]);
    for (let i = 0; i < 3; i++) await poll();
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_late_sent", "payout_release", "payout_reserve"]);

    // The release notice, delivered after the money turned out to have left, is no longer true and is
    // skipped; the refund's own notice still goes: exactly one "back in your balance".
    await sendCashoutMail(deps);
    expect((await h.notifier.sent()).filter((m) => m.to === p.email && m.template === "cashout_returned")).toHaveLength(1);
  });

  it("late watch, refund first: a refund credited before the late transfer is seen is taken as the refund at once", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await toFundingUnknown(deps);
    const { depositAddress } = await payout(h, p.payoutId);
    clock.advance(3_601_000);
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("failed");
    clock.advance(1_000);

    // The late transfer and the provider's refund both land; the refund is credited first, as a payment.
    const late = await fakes.chain.emit({ to: depositAddress ?? "", from: p.address, amount: p.amount });
    const refund = await confirmed(fakes, p.address, p.amount);
    await fakes.chain.confirm(late.txHash, 13);
    await depositHint(deps, hintMsg(refund.txHash, clock.now()));
    expect((await payout(h, p.payoutId)).state).toBe("failed");
    expect(await balances(h, p.userId)).toEqual({ available: 150_780_000n, reserved: 0n }); // for now, too much

    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("returned");
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    expect(await h.t.owner`select payout_id from deposits where tx_hash = ${refund.txHash}`).toEqual([{ payout_id: p.payoutId }]);
    await sendCashoutMail(deps);
    const mail = (await h.notifier.sent()).filter((m) => m.to === p.email);
    // The release email may have gone first; the payment email for the refund never does.
    expect(mail.filter((m) => m.template === "payment_received")).toEqual([]);
    expect(mail.filter((m) => m.template === "cashout_returned").length).toBeGreaterThanOrEqual(1);
  });

  it("late funding watch: a transfer-rejected release is watched too, and a late transfer from the user's wallet is caught", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await seedPayout(h, clock, { amount: "50.78" }); // .78: the fake moves nothing
    await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
    // The provider definitively refused the transfer: released at once, but still watched.
    fakes.afterTransfer = async () => ({ kind: "rejected", code: "TRANSFER_REFUSED", message: "x" });
    await payoutFund(deps, msgFor("payout.fund", p.payoutId));
    const released = await payout(h, p.payoutId);
    expect(released).toMatchObject({ state: "failed", failureReason: "transfer_rejected:TRANSFER_REFUSED" });
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("failed");

    // The refusal was wrong after all: the money reaches the deposit address from the user's wallet.
    await confirmed(fakes, released.depositAddress ?? "", p.amount, p.address);
    h.logs.length = 0;
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("returning");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_late_sent", "payout_release", "payout_reserve"]);
    expect(await balances(h, p.userId)).toEqual({ available: 49_220_000n, reserved: 0n });
    expect(reviewAlerts(p.payoutId)).toEqual([{ event: "payout.needs_review", payoutId: p.payoutId }]);
  });

  it("one payout failing in the late watch does not stop the rest of its page", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const [broken, late, quiet] = [await toFundingUnknown(deps), await toFundingUnknown(deps), await toFundingUnknown(deps)];
    if (!broken || !late || !quiet) throw new Error("none");
    clock.advance(3_601_000);
    await createPayoutPoll(deps)(); // all three released as funding_unseen
    const page = await Promise.all([broken, late, quiet].map((x) => payout(h, x.payoutId)));
    for (const x of page) expect(x).toMatchObject({ state: "failed", lateScanFromBlock: null });
    for (const x of [broken, late]) await confirmed(fakes, (await payout(h, x.payoutId)).depositAddress ?? "", x.amount, x.address);

    // Reading the first payout back throws; the others are still applied, and the quiet one's cursor moves.
    const uow: UnitOfWork = {
      run: (fn) =>
        deps.uow.run((r) =>
          fn({ ...r, payouts: { ...r.payouts, get: async (id) => (id === broken.payoutId ? Promise.reject(new Error("boom")) : r.payouts.get(id)) } }),
        ),
    };
    h.logs.length = 0;
    const result = await watchLateFunding({ ...deps, uow }, page);
    expect(result).toMatchObject({ scanned: 3, seen: 1, ok: false });
    expect((await payout(h, broken.payoutId)).state).toBe("failed");
    expect((await payout(h, late.payoutId)).state).toBe("returning");
    expect((await payout(h, quiet.payoutId)).lateScanFromBlock).not.toBeNull();
    expect(h.logs.filter((l) => l.event === "payout.late_watch")).toEqual([
      { event: "payout.late_watch", payoutId: broken.payoutId, outcome: "error", errorName: "Error" },
    ]);
  });

  it("the late watch ignores a full transfer from anyone but the user's own wallet", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await toFundingUnknown(deps);
    const { depositAddress } = await payout(h, p.payoutId);
    clock.advance(3_601_000);
    await poll();
    await confirmed(fakes, depositAddress ?? "", p.amount); // a stranger's transfer
    await poll();
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("failed");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_release", "payout_reserve"]);
  });

  it("the late watch scans every watched payout in one pass, however many there are", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const watched = [];
    for (let i = 0; i < 12; i++) watched.push(await toFundingUnknown(deps));
    clock.advance(3_601_000);
    await poll();
    await poll(); // resolution pages 10 at a time
    for (const w of watched) expect((await payout(h, w.payoutId)).state).toBe("failed");
    const newest = watched.at(-1);
    if (!newest) throw new Error("none");
    await h.t.owner`update payouts set updated_at = updated_at + interval '1 second' where id = ${newest.payoutId}`; // last released
    const late = await payout(h, newest.payoutId);
    await confirmed(fakes, late.depositAddress ?? "", newest.amount, newest.address);
    let transfers = 0;
    const counting = { ...deps, observer: { ...fakes.chain, head: fakes.chain.head.bind(fakes.chain), transfersInTx: fakes.chain.transfersInTx.bind(fakes.chain), transfersTo: (...a: Parameters<typeof fakes.chain.transfersTo>) => (transfers++, fakes.chain.transfersTo(...a)) } };
    await createPayoutPoll(counting)();
    expect((await payout(h, newest.payoutId)).state).toBe("returning");
    expect(transfers).toBeLessThanOrEqual(1); // one batched scan for all twelve addresses
  });

  it("the late watch ignores payouts released before anything was sent, and stops after 7 days", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    // Drift cancels at initiate: nothing was ever sent.
    const drifted = await seedPayout(h, clock, { amount: "50.88" });
    await payoutInitiate(deps, msgFor("payout.initiate", drifted.payoutId));
    const d = await payout(h, drifted.payoutId);
    expect(d).toMatchObject({ state: "failed", failureReason: "drift" });
    await confirmed(fakes, d.depositAddress ?? "", drifted.amount);
    await poll();
    expect((await payout(h, drifted.payoutId)).state).toBe("failed");

    // Unseen funding, but the transfer turns up only after the 7-day watch.
    const p = await toFundingUnknown(deps);
    const { depositAddress } = await payout(h, p.payoutId);
    clock.advance(3_601_000);
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("failed");
    clock.advance(7 * 24 * 3_600_000 + 1_000);
    await confirmed(fakes, depositAddress ?? "", p.amount, p.address);
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("failed");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_release", "payout_reserve"]);
  });
});
