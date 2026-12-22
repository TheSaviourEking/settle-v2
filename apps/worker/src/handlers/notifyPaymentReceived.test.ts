import { newId, renderNotification, usd } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import { describe, expect, it } from "vitest";
import { seedUser, useWorker } from "../testing/harness.js";
import { seedCreditedDeposit } from "../testing/payouts.js";
import { notifyPaymentReceived } from "./notifyPaymentReceived.js";

const h = useWorker();
const msg = (payload: unknown): OutboxMessage => ({ id: newId(), topic: "notify.payment_received", key: "k", payload, attempts: 0 });

describe("notify.payment_received", () => {
  it("a send carries via, note and serial; with no receipt it falls back to the payload's name", async () => {
    const userId = await seedUser(h);
    const out = await notifyPaymentReceived(h.deps(), msg({ userId, depositId: null, serial: "STL-NONE-0001", amount: "50000000", payerName: "Ada Okafor", note: "Logo", via: "send" }));
    expect(out).toEqual({ do: "complete" });
    const m = (await h.notifier.sent()).at(-1);
    expect(m?.data).toEqual({ amount: "$50.00", payer: "Ada Okafor", via: "send", serial: "STL-NONE-0001", note: "Logo" });
  });

  it("an email about a receipted payment adds its serial, time and the link's note; a send adds the sender's username", async () => {
    const userId = await seedUser(h);
    const senderId = newId();
    await h.deps().uow.run((r) => r.accounts.insertUser({ id: senderId, username: "tunde", displayName: "Tunde Bakare", now: new Date() }));
    const linkId = newId();
    await h.t.owner`insert into payment_links (id, user_id, slug, amount, note, status) values (${linkId}, ${userId}, ${linkId.slice(-8)}, 400000000, 'Logo design', 'open')`;
    const depositId = await seedCreditedDeposit(h, { userId, address: `0x${"2".repeat(40)}`, providerAccountId: "fake-acct-ada" }, usd(400_000_000n), new Date());
    const at = new Date("2026-11-16T11:04:00.000Z");
    const intentId = newId();
    await h.t.owner`insert into payer_intents (id, user_id, link_id, payer_name, amount, expires_at, status)
      values (${intentId}, ${userId}, ${linkId}, 'Hans Becker', 400000000, now() + interval '1 hour', 'matched')`;
    await h.deps().uow.run((r) =>
      r.deposits.insertReceipt({ id: newId(), serial: "STL-4Q7K-2291", depositId, userId, linkId, intentId, payerName: "Hans Becker", amount: usd(400_000_000n), createdAt: at }),
    );
    await notifyPaymentReceived(h.deps(), msg({ userId, depositId, serial: "STL-4Q7K-2291", amount: "400000000", payerName: "Hans Becker" }));
    expect((await h.notifier.sent()).at(-1)?.data).toEqual({ amount: "$400.00", payer: "Hans Becker", serial: "STL-4Q7K-2291", note: "Logo design", paidAt: at.toISOString() });
  });

  it("a payer's payment keeps the paid-you copy and data", async () => {
    const userId = await seedUser(h);
    await notifyPaymentReceived(h.deps(), msg({ userId, depositId: null, serial: "STL-NONE-0002", amount: "12000000", payerName: "Hans" }));
    const m = (await h.notifier.sent()).at(-1);
    expect(m?.data).toEqual({ amount: "$12.00", payer: "Hans" });
  });

  it("an anonymous payment leaves the payer out, so the email promises nobody a copy", async () => {
    const userId = await seedUser(h);
    const depositId = await seedCreditedDeposit(h, { userId, address: `0x${"3".repeat(40)}`, providerAccountId: "fake-acct-anon" }, usd(3_000_000n), new Date());
    await h.deps().uow.run((r) =>
      r.deposits.insertReceipt({ id: newId(), serial: "STL-7H3D-5120", depositId, userId, linkId: null, intentId: null, payerName: null, amount: usd(3_000_000n), createdAt: new Date() }),
    );
    await notifyPaymentReceived(h.deps(), msg({ userId, depositId, serial: "STL-7H3D-5120", amount: "3000000", payerName: null }));
    const data = (await h.notifier.sent()).at(-1)?.data ?? {};
    expect(data).not.toHaveProperty("payer");
    const r = renderNotification("payment_received", data, { app: "https://app.settle.test", site: "https://settle.test" });
    expect(r.subject).toBe("Someone paid you $3.00");
    expect(r.text).toContain("This mark is drawn from the receipt number");
    expect(r.text).not.toContain("copy shows");
  });

  it("a phone-only person is not texted, whatever an earlier queued job says: it completes without sending", async () => {
    const userId = await seedUser(h, { contact: { kind: "phone", value: "+2348012345678" } });
    const before = (await h.notifier.sent()).length;
    for (const via of [{}, { via: "send", note: "Logo" }]) {
      h.logs.length = 0;
      expect(await notifyPaymentReceived(h.deps(), msg({ userId, depositId: null, serial: "STL-NONE-0003", amount: "5000000", payerName: "Chidi", ...via }))).toEqual({ do: "complete" });
      expect(h.logs).toContainEqual(expect.objectContaining({ event: "outbox.notify_skipped", reason: "no_email" }));
      expect(JSON.stringify(h.logs)).not.toContain("+2348012345678");
    }
    expect((await h.notifier.sent()).length).toBe(before);
  });
});
