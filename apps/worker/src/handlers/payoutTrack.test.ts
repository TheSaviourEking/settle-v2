import { enqueuePaymentStatusHint } from "@settle/application";
import { newId, usd } from "@settle/contracts";
import { FixedClock, memoryStore } from "@settle/fakes";
import type { OutboxMessage } from "@settle/persistence";
import { beforeEach, describe, expect, it } from "vitest";
import { createPayoutPoll } from "../loops/payoutPoll.js";
import { runOutboxOnce } from "../loops/outbox.js";
import { dbNow, outboxRows, useWorker } from "../testing/harness.js";
import { balances, entryKinds, msgFor, payout, payoutDeps, payoutFakes, seedConfig, seedPayout, type PayoutFakes, type SeededPayout } from "../testing/payouts.js";
import type { WorkerDeps } from "../types.js";
import { depositHint } from "./depositHint.js";
import { notifyCashout } from "./notifyCashout.js";
import { notifyPaymentReceived } from "./notifyPaymentReceived.js";
import { payoutTrack } from "./payoutTrack.js";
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

/** A payout initiated and funded: its deposit is at the provider. */
async function funded(deps: WorkerDeps, amount: string): Promise<SeededPayout> {
  const p = await seedPayout(h, clock, { amount });
  await payoutInitiate(deps, msgFor("payout.initiate", p.payoutId));
  await payoutFund(deps, msgFor("payout.fund", p.payoutId));
  expect((await payout(h, p.payoutId)).state).toBe("funded");
  return p;
}

/** Every transfer the chain shows to `address`, confirmed `n` times. */
async function confirmAllTo(fakes: PayoutFakes, address: string, n = 12) {
  const r = await fakes.chain.transfersTo("base", [address], 0n);
  if (r.kind !== "ok") throw new Error("chain lookup failed");
  for (const t of r.value.transfers) await fakes.chain.confirm(t.txHash, n);
  return r.value.transfers;
}

const hintMsg = (txHash: string, at: Date): OutboxMessage => ({
  id: newId(),
  topic: "deposit.hint",
  key: `hook:base:${txHash}`,
  payload: { chain: "base", txHash, firstSeenAt: at.toISOString() },
  attempts: 0,
});

const cashoutMsg = (payoutId: string, kind: string): OutboxMessage => ({ id: newId(), topic: "notify.cashout", key: `${payoutId}:${kind}`, payload: { payoutId, kind }, attempts: 0 });

describe("payout tracking", () => {
  it("completed posts complete once and notifies done", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await funded(deps, "50.00");

    await poll(); // the provider has the deposit: processing
    expect((await payout(h, p.payoutId)).state).toBe("processing");
    clock.advance(7_000);
    await poll(); // completed
    for (let i = 0; i < 3; i++) await poll();

    const after = await payout(h, p.payoutId);
    expect(after).toMatchObject({ state: "completed", providerStatus: "completed", completedAt: clock.now() });
    expect(after.ngnOutKobo).toBe(after.ngnNetKobo);
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_complete", "payout_reserve"]);
    // D8: the provider's developer fee (0.8% of $50) goes to Settle's fees.
    const [entry] = await h.t.owner<{ postings: Array<{ account_key: string; amount: string }> }[]>`
      select json_agg(json_build_object('account_key', p.account_key, 'amount', p.amount::text) order by p.account_key) as postings
      from journal_entries e join postings p on p.entry_id = e.id where e.idempotency_key = ${`payout:${p.payoutId}:complete`}`;
    expect(entry?.postings).toEqual(
      expect.arrayContaining([
        { account_key: "settle:fee_wallet", amount: "400000" },
        { account_key: "settle:fees", amount: "-400000" },
        { account_key: `user:${p.userId}:reserved`, amount: "50000000" },
      ]),
    );
    expect(await balances(h, p.userId)).toEqual({ available: 50_000_000n, reserved: 0n });
    expect((await outboxRows(h, "notify.cashout")).map((r) => r.key)).toEqual([`${p.payoutId}:done`]);

    expect(await notifyCashout(deps, cashoutMsg(p.payoutId, "done"))).toEqual({ do: "complete" });
    const sent = (await h.notifier.sent()).filter((m) => m.to === p.email);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      channel: "email",
      template: "cashout_done",
      data: { ngnOut: "70,270.30", bank: "GTBank", last4: "6789", seconds: "7", amount: "50.00", rate: "1,416.74", feePercent: "0.8", fee: "566.70", got: "70,270.30" },
    });
  });

  it("failure after funding goes to returning, then returned when the refund deposit lands", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await funded(deps, "50.66"); // .66: the provider fails after funding and refunds the deposit

    await poll();
    const returning = await payout(h, p.payoutId);
    expect(returning.state).toBe("returning");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve", "payout_sent"]);
    expect(await balances(h, p.userId)).toEqual({ available: 49_340_000n, reserved: 0n });

    // The refund comes back to the user's own Base address as an ordinary deposit.
    const [refund] = await confirmAllTo(fakes, p.address);
    if (!refund) throw new Error("no refund on chain");
    expect(refund.amount).toBe(p.amount);
    expect(await depositHint(deps, hintMsg(refund.txHash, clock.now()))).toEqual({ do: "complete" });

    expect((await payout(h, p.payoutId)).state).toBe("returned");
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    const linked = await h.t.owner<{ payout_id: string | null }[]>`select payout_id from deposits where tx_hash = ${refund.txHash}`;
    expect(linked).toEqual([{ payout_id: p.payoutId }]);
    expect(await outboxRows(h, "notify.payment_received")).toEqual([]);
    expect((await outboxRows(h, "notify.cashout")).map((r) => r.key)).toEqual([`${p.payoutId}:returned:refund`]);
    expect(await h.t.owner`select 1 from receipts r join deposits d on d.id = r.deposit_id where d.tx_hash = ${refund.txHash}`).toHaveLength(0);

    // A duplicate hint and more polls change nothing: available is restored exactly once.
    expect(await depositHint(deps, hintMsg(refund.txHash, clock.now()))).toEqual({ do: "complete" });
    for (let i = 0; i < 3; i++) await poll();
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    expect((await payout(h, p.payoutId)).state).toBe("returned");

    expect(await notifyCashout(deps, cashoutMsg(p.payoutId, "returned"))).toEqual({ do: "complete" });
    const sent = (await h.notifier.sent()).filter((m) => m.to === p.email);
    expect(sent).toEqual([
      { channel: "email", to: p.email, template: "cashout_returned", data: { amount: "50.66", bank: "GTBank", last4: "6789", startedAt: expect.any(String), returnedAt: expect.any(String), retryUrl: "http://localhost:3000/cash-out" } },
    ]);
  });

  it("refund first: a refund credited before the failure is tracked is taken as the refund when the payout turns returning", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await funded(deps, "50.00");
    clock.advance(1_000);
    // The provider fails the payout and its refund lands before we look at the status.
    await fakes.offramp.setStatus(p.payoutId, "failed");
    const refund = await fakes.chain.emit({ to: p.address, amount: p.amount });
    await fakes.chain.confirm(refund.txHash, 12);
    await depositHint(deps, hintMsg(refund.txHash, clock.now()));
    expect((await outboxRows(h, "notify.payment_received")).map((r) => r.key)).toHaveLength(1); // credited as a payment, for now
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 50_000_000n });

    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("returned");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve", "payout_sent"]);
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
    expect(await h.t.owner`select payout_id from deposits where tx_hash = ${refund.txHash}`).toEqual([{ payout_id: p.payoutId }]);
    expect((await outboxRows(h, "notify.cashout")).map((r) => r.key)).toEqual([`${p.payoutId}:returned:refund`]);

    // At send time the payment email sees the deposit is a refund and stays quiet; the return email goes.
    const [paid] = await h.t.owner<{ key: string; payload: unknown }[]>`select key, payload from outbox where topic = 'notify.payment_received'`;
    expect(await notifyPaymentReceived(deps, { id: newId(), topic: "notify.payment_received", key: paid?.key ?? "", payload: paid?.payload, attempts: 0 })).toEqual({ do: "complete" });
    expect(await notifyCashout(deps, { id: newId(), topic: "notify.cashout", key: "k", payload: { payoutId: p.payoutId, kind: "returned", via: "refund" }, attempts: 0 })).toEqual({ do: "complete" });
    expect((await h.notifier.sent()).filter((m) => m.to === p.email).map((m) => m.template)).toEqual(["cashout_returned"]);
  });

  it("a webhook still tracks a returning payout: a later completed goes to review (the poll does not track it)", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await funded(deps, "50.00");
    await fakes.offramp.setStatus(p.payoutId, "failed");
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("returning");
    await fakes.offramp.setStatus(p.payoutId, "completed");
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("returning");
    h.logs.length = 0;
    expect(await payoutTrack(deps, msgFor("payout.track", p.payoutId))).toEqual({ do: "complete" });
    expect((await payout(h, p.payoutId)).state).toBe("needs_review");
    expect(h.logs.filter((l) => l.event === "payout.needs_review")).toEqual([{ event: "payout.needs_review", payoutId: p.payoutId }]);
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve", "payout_sent"]);
  });

  it("a payment smaller than the payout while it is returning stays an ordinary payment", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await funded(deps, "50.00");
    await fakes.offramp.setStatus(p.payoutId, "failed");
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("returning");

    const short = await fakes.chain.emit({ to: p.address, amount: usd(49_000_000n) });
    await fakes.chain.confirm(short.txHash, 12);
    h.logs.length = 0;
    expect(await depositHint(deps, hintMsg(short.txHash, clock.now()))).toEqual({ do: "complete" });

    // Not taken as a short refund: credited as a payment, and the payout keeps waiting for its refund.
    expect((await payout(h, p.payoutId)).state).toBe("returning");
    expect(await balances(h, p.userId)).toEqual({ available: 99_000_000n, reserved: 0n });
    expect(h.logs.filter((l) => l.event === "payout.needs_review")).toEqual([]);
    expect(await outboxRows(h, "notify.cashout")).toEqual([]);
    expect(await outboxRows(h, "notify.payment_received")).toHaveLength(1);
  });

  it("a deposit while no payout is returning is credited exactly as today", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await funded(deps, "50.00");
    const pay = await fakes.chain.emit({ to: p.address, amount: usd(5_000_000n) });
    await fakes.chain.confirm(pay.txHash, 12);
    await depositHint(deps, hintMsg(pay.txHash, clock.now()));
    expect((await payout(h, p.payoutId)).state).toBe("funded");
    expect((await outboxRows(h, "notify.payment_received")).map((r) => r.key)).toHaveLength(1);
    expect(await h.t.owner`select payout_id from deposits where tx_hash = ${pay.txHash}`).toEqual([{ payout_id: null }]);
  });

  it("a deposit a payer's open intent was waiting for is their payment, even while a cash-out is returning", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await funded(deps, "50.00");
    await fakes.offramp.setStatus(p.payoutId, "failed");
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("returning");
    await deps.uow.run((r) =>
      r.links.insertIntent({ id: newId(), userId: p.userId, linkId: null, payerName: "Bola", note: null, amount: p.amount, createdAt: clock.now(), expiresAt: new Date(clock.now().getTime() + 600_000) }),
    );
    const paid = await fakes.chain.emit({ to: p.address, amount: p.amount });
    await fakes.chain.confirm(paid.txHash, 12);
    await depositHint(deps, hintMsg(paid.txHash, clock.now()));
    expect((await payout(h, p.payoutId)).state).toBe("returning");
    expect((await outboxRows(h, "notify.payment_received")).map((r) => r.key)).toHaveLength(1);
    expect(await balances(h, p.userId)).toEqual({ available: 100_000_000n, reserved: 0n });
  });

  it("SCHEDULED then COMPLETED completes", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await funded(deps, "50.00");
    await fakes.offramp.setStatus(p.payoutId, "scheduled");
    await poll();
    expect(await payout(h, p.payoutId)).toMatchObject({ state: "processing", providerStatus: "scheduled" });
    await fakes.offramp.setStatus(p.payoutId, "completed");
    await poll();
    expect((await payout(h, p.payoutId)).state).toBe("completed");
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_complete", "payout_reserve"]);
  });

  it("an unknown provider status changes nothing", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const poll = createPayoutPoll(deps);
    const p = await funded(deps, "50.00");
    const before = await payout(h, p.payoutId);
    await fakes.offramp.setRawStatus(p.payoutId, "ON_HOLD_FOR_REASONS");
    await poll();
    await poll();
    expect(await payout(h, p.payoutId)).toEqual(before);
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
  });

  it("a status read the provider refuses (PAYOUT_NOT_FOUND) never changes a funded payout", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await funded(deps, "50.00");
    const before = await payout(h, p.payoutId);
    const forgetful = payoutFakes(clock, { offrampStore: memoryStore() });
    await createPayoutPoll({ ...deps, offramp: forgetful.offramp })();
    expect(await payout(h, p.payoutId)).toEqual(before);
    expect(await entryKinds(h, p.payoutId)).toEqual(["payout_reserve"]);
  });

  it("a payment_status hint triggers tracking", async () => {
    const fakes = payoutFakes(clock);
    const deps = payoutDeps(h, clock, fakes);
    const p = await funded(deps, "50.00");
    const webhookId = newId();
    const queued = await deps.uow.run(async (r) => [
      await enqueuePaymentStatusHint(r, { reference: p.payoutId, webhookId, now: clock.now() }),
      await enqueuePaymentStatusHint(r, { reference: newId(), webhookId, now: clock.now() }), // not a payout of ours
      await enqueuePaymentStatusHint(r, { reference: "r1", webhookId, now: clock.now() }), // not even an id
    ]);
    expect(queued).toEqual([true, false, false]);
    expect((await outboxRows(h, "payout.track")).map((r) => r.key)).toEqual([`${p.payoutId}:${webhookId}`]);

    await runOutboxOnce(deps);
    expect((await outboxRows(h, "payout.track")).map((r) => r.status)).toEqual(["done"]);
    expect((await payout(h, p.payoutId)).state).toBe("processing");
  });
});
