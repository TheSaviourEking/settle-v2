import { enqueueDepositHint } from "@settle/application";
import { renderNotification } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import type { ChainObserver } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { runOutboxOnce } from "../loops/outbox.js";
import { createTransferPoll } from "../loops/transferPoll.js";
import { outboxRows, useWorker } from "../testing/harness.js";
import { payoutDeps, payoutFakes, seedConfig, type PayoutFakes } from "../testing/payouts.js";
import { seedSend, transfer, transferMsg } from "../testing/transfers.js";
import { transferSend } from "./transferSend.js";

const h = useWorker();
let clock: FixedClock;
let fakes: PayoutFakes;

beforeEach(async () => {
  clock = new FixedClock(new Date());
  fakes = payoutFakes(clock);
  h.logs.length = 0;
});

/** The fake chain with `head` replaced (spreading the class instance would drop its methods). */
const observerWith = (over: Partial<ChainObserver>): ChainObserver => ({
  head: (c) => fakes.chain.head(c),
  transfersInTx: (c, x) => fakes.chain.transfersInTx(c, x),
  txReceipt: (c, x) => fakes.chain.txReceipt(c, x),
  transfersTo: (c, a, f) => fakes.chain.transfersTo(c, a, f),
  ...over,
});

describe("transfer.send", () => {
  it("the recipient email says \"Ada Okafor sent you $50.00\"", async () => {
    await seedConfig(h);
    const s = await seedSend(h, clock, fakes, { amount: "50.00", note: "Second shooter, Saturday" });
    const deps = payoutDeps(h, clock, fakes);
    await runOutboxOnce(deps); // transfer.send: the wallet call, recorded as sent
    const sent = await transfer(h, s.transferId);
    expect(sent.state).toBe("sent");
    expect(fakes.transfers).toEqual([{ to: s.recipientAddress, amount: s.amount }]);
    // The chain poll would hint it; the deposit credits the recipient and tells them.
    await deps.uow.run((r) => enqueueDepositHint(r.outbox, { source: "hook", chain: "base", txHash: sent.txHash ?? "", firstSeenAt: clock.now() }));
    await runOutboxOnce(deps); // deposit.hint
    await runOutboxOnce(deps); // notify.payment_received
    const mail = (await h.notifier.sent()).filter((m) => m.to === s.recipientEmail);
    expect(mail).toHaveLength(1);
    const [m] = mail;
    if (!m) throw new Error("no mail");
    expect(m.template).toBe("payment_received");
    const rendered = renderNotification(m.template, m.data);
    expect(rendered.subject).toBe("Ada Okafor sent you $50.00");
    expect(rendered.text).toContain("For Second shooter, Saturday. It's in your balance now.");
    expect(rendered.text).toContain(`Receipt ${s.serial}.`);

    await createTransferPoll(deps)();
    expect((await transfer(h, s.transferId)).state).toBe("completed");
    // Logs carry the transfer id and serial, never an address or a hash.
    for (const l of h.logs) {
      const line = JSON.stringify(l);
      for (const secret of [s.recipientAddress, s.senderAddress, sent.txHash ?? "x", s.recipientEmail]) expect(line, line).not.toContain(secret.slice(2));
    }
  });

  it("the payer name is read from the receipt when the mail goes out", async () => {
    await seedConfig(h);
    const s = await seedSend(h, clock, fakes, { amount: "20.00" });
    const deps = payoutDeps(h, clock, fakes);
    await runOutboxOnce(deps);
    const sent = await transfer(h, s.transferId);
    await deps.uow.run((r) => enqueueDepositHint(r.outbox, { source: "hook", chain: "base", txHash: sent.txHash ?? "", firstSeenAt: clock.now() }));
    await runOutboxOnce(deps);
    // Whatever the payload says, the receipt's set-once name is what the recipient sees.
    await h.t.owner`update outbox set payload = jsonb_set(payload, '{payerName}', 'null') where topic = 'notify.payment_received'`;
    await runOutboxOnce(deps);
    const [m] = (await h.notifier.sent()).filter((x) => x.to === s.recipientEmail);
    expect(m?.data["payer"]).toBe("Ada Okafor");
  });

  it("paused defers the queued send without an attempt, and calls nothing", async () => {
    await seedConfig(h, { sendsPaused: true });
    const s = await seedSend(h, clock, fakes, { amount: "50.00" });
    await runOutboxOnce(payoutDeps(h, clock, fakes));
    const [row] = await outboxRows(h, "transfer.send");
    expect(row).toMatchObject({ status: "pending", attempts: 0 });
    expect(row?.in_future_s).toBeGreaterThan(50);
    expect(fakes.transfers).toEqual([]);
    expect((await transfer(h, s.transferId)).state).toBe("reserved");
  });

  it("a frozen or locked sender holds the queued send: no call, no attempt, the reserve stays (D9)", async () => {
    await seedConfig(h);
    const s = await seedSend(h, clock, fakes, { amount: "50.00" });
    await h.t.owner`update users set frozen_at = ${clock.now()} where id = ${s.senderId}`;
    await runOutboxOnce(payoutDeps(h, clock, fakes));
    const [frozen] = await outboxRows(h, "transfer.send");
    expect(frozen).toMatchObject({ status: "pending", attempts: 0 });
    expect(frozen?.in_future_s).toBeGreaterThan(50);
    // Locked with a time: held until it.
    await h.t.owner`update users set frozen_at = null, money_out_locked_until = ${new Date(Date.now() + 7_200_000)} where id = ${s.senderId}`;
    await h.t.owner`update outbox set available_at = now() where topic = 'transfer.send'`;
    await runOutboxOnce(payoutDeps(h, clock, fakes));
    const [locked] = await outboxRows(h, "transfer.send");
    expect(locked).toMatchObject({ status: "pending", attempts: 0 });
    expect(locked?.in_future_s).toBeGreaterThan(3_600);
    expect(fakes.transfers).toEqual([]);
    expect((await transfer(h, s.transferId)).state).toBe("reserved");
    // The first hold warns (ops sees it); later looks are info.
    expect(h.logs.filter((l) => l.event.startsWith("transfer.send_held"))).toEqual([
      { event: "transfer.send_held_first", transferId: s.transferId, serial: s.serial, block: "ACCOUNT_FROZEN" },
      { event: "transfer.send_held", transferId: s.transferId, serial: s.serial, block: "MONEY_OUT_LOCKED" },
    ]);
    // Unlocked by ops (as the owner): the send goes.
    await h.t.owner`update users set money_out_locked_until = null where id = ${s.senderId}`;
    await h.t.owner`update outbox set available_at = now() where topic = 'transfer.send'`;
    await runOutboxOnce(payoutDeps(h, clock, fakes));
    expect(fakes.transfers).toHaveLength(1);
    expect((await transfer(h, s.transferId)).state).not.toBe("reserved");
  });

  it("is never retried: a send job that dies before the call alerts a person once and keeps the reserve", async () => {
    await seedConfig(h);
    const s = await seedSend(h, clock, fakes, { amount: "50.00" });
    const stuck = observerWith({ head: () => new Promise(() => {}) });
    await runOutboxOnce(payoutDeps(h, clock, fakes, { observer: stuck, handlerTimeoutMs: 50 }));
    const [row] = await outboxRows(h, "transfer.send");
    expect(row).toMatchObject({ status: "dead", attempts: 1 });
    const x = await transfer(h, s.transferId);
    expect(x.state).toBe("reserved");
    expect(x.reviewFlaggedAt).not.toBeNull();
    expect(h.logs.filter((l) => l.event === "transfer.needs_review")).toEqual([{ event: "transfer.needs_review", transferId: s.transferId, serial: s.serial }]);
    expect(fakes.transfers).toEqual([]);
  });

  it("a send job that dies mid-call is left to the stale sweep, never sent again", async () => {
    await seedConfig(h);
    const s = await seedSend(h, clock, fakes, { amount: "50.00" });
    fakes.afterTransfer = () => new Promise(() => {}); // the money moved; the answer never comes
    await runOutboxOnce(payoutDeps(h, clock, fakes, { handlerTimeoutMs: 50 }));
    expect((await outboxRows(h, "transfer.send"))[0]).toMatchObject({ status: "dead", attempts: 1 });
    expect((await transfer(h, s.transferId)).state).toBe("sending");
    expect(h.logs.filter((l) => l.event === "transfer.needs_review")).toEqual([]);
    fakes.afterTransfer = null;
    clock.advance(121_000);
    await createTransferPoll(payoutDeps(h, clock, fakes))();
    expect((await transfer(h, s.transferId)).state).toBe("completed");
    expect(fakes.transfers).toHaveLength(1);
  });

  it("a malformed payload is dead-lettered at once", async () => {
    expect(await transferSend(h.deps(), transferMsg(42))).toMatchObject({ do: "fail", maxAttempts: 1 });
  });
});
