import { newId } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import { describe, expect, it } from "vitest";
import { seedUser, useWorker } from "../testing/harness.js";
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

  it("a payer's payment keeps the paid-you copy and data", async () => {
    const userId = await seedUser(h);
    await notifyPaymentReceived(h.deps(), msg({ userId, depositId: null, serial: "STL-NONE-0002", amount: "12000000", payerName: "Hans" }));
    const m = (await h.notifier.sent()).at(-1);
    expect(m?.data).toEqual({ amount: "$12.00", payer: "Hans" });
  });
});
