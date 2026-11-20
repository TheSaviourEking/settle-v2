import { newId, renderNotification } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import { describe, expect, it } from "vitest";
import { EMAIL, seedUser, useWorker } from "../testing/harness.js";
import { notifySecurity } from "./notifySecurity.js";

const h = useWorker();
const PHONE = "+2348030000000";
const ADDRESS = "0x12cdef0000000000000000000000000000aaab34";
const NOW = new Date("2026-11-20T09:00:00Z");
const msg = (payload: unknown): OutboxMessage => ({ id: newId(), topic: "notify.security", key: "k", payload, attempts: 0 });

async function savedAddress(userId: string, label: string | null = "Cold store"): Promise<string> {
  const id = newId();
  await h.deps().uow.run(async (r) => {
    await r.withdrawAddresses.insertPending({ id, userId, chain: "base", address: ADDRESS, label, screenedAt: NOW, createdAt: NOW });
    await r.withdrawAddresses.activate(userId, id, NOW, new Date(NOW.getTime() + 86_400_000));
  });
  return id;
}

describe("notify.security", () => {
  it("adding an address sends the security message by email and by SMS, with the label and a shortened address only", async () => {
    const userId = await seedUser(h);
    await h.deps().uow.run((r) => r.accounts.insertContact({ userId, contact: { kind: "phone", value: PHONE } }));
    const addressId = await savedAddress(userId);
    h.logs.length = 0;
    for (const channel of ["email", "sms"]) {
      expect(await notifySecurity(h.deps(), msg({ template: "withdraw_address_added", userId, addressId, channel }))).toEqual({ do: "complete" });
    }
    const sent = (await h.notifier.sent()).filter((m) => m.template === "withdraw_address_added");
    expect(sent.map((m) => [m.channel, m.to])).toEqual([
      ["email", EMAIL],
      ["sms", PHONE],
    ]);
    for (const m of sent) {
      expect(m.data).toEqual({ label: "Cold store", address: "0x12…ab34", usableFrom: "2026-11-21T09:00:00.000Z" });
      const r = renderNotification(m.template, m.data);
      expect(r.subject).toBe("A new address was added to your Settle account");
      expect(`${r.text} ${r.sms}`).toContain("10:00 on 21 Nov 2026, Lagos time");
      expect(`${r.text} ${r.html} ${r.sms}`).not.toContain(ADDRESS);
    }
    expect(JSON.stringify(h.logs)).not.toContain(ADDRESS);
  });

  it("a channel the person has no contact for completes without sending", async () => {
    const userId = await seedUser(h);
    const addressId = await savedAddress(userId);
    const before = (await h.notifier.sent()).length;
    expect(await notifySecurity(h.deps(), msg({ template: "withdraw_address_added", userId, addressId, channel: "sms" }))).toEqual({ do: "complete" });
    expect((await h.notifier.sent()).length).toBe(before);
  });

  it("a malformed payload or an unknown address is dead-lettered at once; an unknown notifier outcome is retried", async () => {
    expect(await notifySecurity(h.deps(), msg({ template: "party", userId: newId(), addressId: newId(), channel: "email" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    expect(await notifySecurity(h.deps(), msg({ template: "withdraw_address_added", userId: newId(), addressId: newId(), channel: "pigeon" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    const userId = await seedUser(h);
    expect(await notifySecurity(h.deps(), msg({ template: "withdraw_address_added", userId, addressId: newId(), channel: "email" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    const addressId = await savedAddress(userId);
    const unsure = h.deps({ notifier: { send: async () => ({ kind: "unknown", evidence: "timeout" }) } });
    expect(await notifySecurity(unsure, msg({ template: "withdraw_address_added", userId, addressId, channel: "email" }))).toMatchObject({ do: "fail", maxAttempts: 5 });
  });
});
