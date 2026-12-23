import { newId, parseUsd, renderNotification } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import type { OutboxMessage } from "@settle/persistence";
import { beforeEach, describe, expect, it } from "vitest";
import { useWorker } from "../testing/harness.js";
import { payoutFakes, seedConfig, seedCreditedDeposit } from "../testing/payouts.js";
import { seedSend, type SeededSend } from "../testing/transfers.js";
import { notifyPaymentSent } from "./notifyPaymentSent.js";

const h = useWorker();
let clock: FixedClock;

beforeEach(async () => {
  clock = new FixedClock(new Date());
  await seedConfig(h);
});

const msg = (payload: unknown): OutboxMessage => ({ id: newId(), topic: "notify.payment_sent", key: "k", payload, attempts: 0 });

/** A send as the poll leaves it once it has arrived, $0.05 of network fee measured. */
async function arrived(note?: string): Promise<SeededSend> {
  const s = await seedSend(h, clock, payoutFakes(clock), { amount: "50.00", ...(note ? { note } : {}) });
  await h.t.owner`update transfers set state = 'completed', actual_fee_usd = ${parseUsd("0.05").toString()}, completed_at = ${new Date(clock.now().getTime() + 10_000)} where id = ${s.transferId}`;
  return s;
}
async function receipt(s: SeededSend): Promise<void> {
  const depositId = await seedCreditedDeposit(h, { userId: s.recipientId, address: s.recipientAddress, providerAccountId: `acct-${s.recipientId}` }, s.amount, clock.now());
  await h.deps().uow.run((r) =>
    r.deposits.insertReceipt({ id: newId(), serial: s.serial, depositId, userId: s.recipientId, linkId: null, intentId: null, payerName: "Ada Okafor", amount: s.amount, transferId: s.transferId, createdAt: clock.now() }),
  );
}
const senderEmail = async (s: SeededSend): Promise<string> => (await h.deps().uow.run((r) => r.accounts.contactOf(s.senderId)))?.value ?? "";
const sentTo = async (to: string) => (await h.notifier.sent()).filter((m) => m.to === to);

describe("notify.payment_sent", () => {
  it("emails the sender the total with the network fee, and the receipt", async () => {
    const s = await arrived("Photos");
    await receipt(s);
    h.logs.length = 0;
    expect(await notifyPaymentSent(h.deps({ clock }), msg({ transferId: s.transferId }))).toEqual({ do: "complete" });
    const to = await senderEmail(s);
    const [m] = await sentTo(to);
    expect(m).toMatchObject({ channel: "email", template: "payment_sent" });
    expect(m?.data).toMatchObject({ recipient: "Tunde Bakare", amount: "50.00", fee: "0.05", total: "50.05", note: "Photos", serial: s.serial, receipt: "true", instant: "true" });
    const r = renderNotification("payment_sent", m?.data ?? {}, { app: "https://app.settle.test", site: "https://settle.test" });
    expect(r.subject).toBe("You sent Tunde Bakare $50.05");
    expect(r.text).toContain(`https://settle.test/r/${s.serial}`);
    expect(await sentTo(s.recipientEmail)).toEqual([]);
    for (const secret of [to, "Tunde", "50.05"]) expect(JSON.stringify(h.logs)).not.toContain(secret);
  });

  it("waits a while for the receipt, then links to Activity instead", async () => {
    const s = await arrived();
    const to = await senderEmail(s);
    expect(await notifyPaymentSent(h.deps({ clock }), msg({ transferId: s.transferId }))).toEqual({ do: "defer", delayMs: 30_000 });
    expect(await sentTo(to)).toEqual([]);
    clock.advance(11 * 60_000);
    expect(await notifyPaymentSent(h.deps({ clock }), msg({ transferId: s.transferId }))).toEqual({ do: "complete" });
    expect((await sentTo(to))[0]?.data).toMatchObject({ receipt: "", serial: s.serial });
  });

  it("a sender with only a phone gets nothing, and the job completes", async () => {
    const s = await arrived();
    await h.t.owner`delete from contacts where user_id = ${s.senderId}`;
    await h.deps().uow.run((r) => r.accounts.insertContact({ userId: s.senderId, contact: { kind: "phone", value: "+2348030000002" } }));
    h.logs.length = 0;
    expect(await notifyPaymentSent(h.deps({ clock }), msg({ transferId: s.transferId }))).toEqual({ do: "complete" });
    expect(await sentTo("+2348030000002")).toEqual([]);
    expect(h.logs.filter((l) => l.event === "outbox.notify_skipped").map((l) => l["reason"])).toEqual(["no_email"]);
  });

  it("is kept and retried when the sender is unavailable", async () => {
    const s = await arrived();
    await receipt(s);
    const down = h.deps({ clock, notifier: { send: async () => ({ kind: "rejected", code: "PROVIDER_UNAVAILABLE", message: "x" }) } });
    expect(await notifyPaymentSent(down, msg({ transferId: s.transferId }))).toMatchObject({ do: "fail", maxAttempts: 5 });
  });

  it("a send that has not arrived is not announced; a malformed payload is dead-lettered", async () => {
    const s = await seedSend(h, clock, payoutFakes(clock), { amount: "50.00" });
    expect(await notifyPaymentSent(h.deps({ clock }), msg({ transferId: s.transferId }))).toEqual({ do: "complete" });
    expect(await sentTo(await senderEmail(s))).toEqual([]);
    expect(await notifyPaymentSent(h.deps(), msg({ transferId: "nope" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
  });
});
