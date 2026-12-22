import { newId, renderNotification } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import { describe, expect, it } from "vitest";
import { seedUser, useWorker } from "../testing/harness.js";
import { notifyRequestReceived } from "./notifyRequestReceived.js";

const ORIGINS = { app: "https://app.settle.test", site: "https://settle.test" };

const h = useWorker();
const msg = (payload: unknown): OutboxMessage => ({ id: newId(), topic: "notify.request_received", key: "k", payload, attempts: 0 });
const BOB_EMAIL = "bob.private@example.com";
const BOB_PHONE = "+2348035550101";

async function bob(contact: { kind: "email" | "phone"; value: string }): Promise<string> {
  const id = newId();
  await h.deps().uow.run(async (r) => {
    await r.accounts.insertUser({ id, username: "bob", displayName: "Bob Okafor", now: new Date() });
    await r.accounts.insertContact({ userId: id, contact });
  });
  return id;
}

async function request(from: string, to: string, over: { status?: string; expires?: string | null; note?: string | null } = {}): Promise<string> {
  const id = newId();
  await h.t.owner`insert into payment_links (id, user_id, slug, amount, note, expires_at, status, requested_from)
    values (${id}, ${from}, ${id.slice(-8)}, 25000000, ${over.note === undefined ? "Rent" : over.note}, ${over.expires ?? null}, ${over.status ?? "open"}, ${to})`;
  return id;
}

describe("notify.request_received", () => {
  it("emails an email contact with the requester's display name, never their contact", async () => {
    const ada = await seedUser(h);
    const to = await bob({ kind: "email", value: BOB_EMAIL });
    const linkId = await request(ada, to);
    h.logs.length = 0;
    expect(await notifyRequestReceived(h.deps(), msg({ linkId }))).toEqual({ do: "complete" });
    const m = (await h.notifier.sent()).at(-1);
    expect(m).toMatchObject({ channel: "email", to: BOB_EMAIL, template: "request_received" });
    expect(m?.data).toEqual({ requester: "Ada Okonkwo", amount: "25.00", note: "Rent", url: "http://localhost:3000/requests" });
    const r = renderNotification("request_received", m?.data ?? {}, ORIGINS);
    expect(r.subject).toBe("Ada Okonkwo requested $25.00 for Rent");
    expect(`${r.text} ${r.html} ${r.sms} ${JSON.stringify(m?.data)}`).not.toContain("ada@example.com");
    expect(JSON.stringify(h.logs)).not.toContain(BOB_EMAIL);
  });

  it("a phone-only person is not texted: the job completes without sending", async () => {
    const ada = await seedUser(h);
    const to = await bob({ kind: "phone", value: BOB_PHONE });
    const linkId = await request(ada, to, { note: null });
    const before = (await h.notifier.sent()).length;
    h.logs.length = 0;
    expect(await notifyRequestReceived(h.deps(), msg({ linkId }))).toEqual({ do: "complete" });
    expect((await h.notifier.sent()).length).toBe(before);
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "outbox.notify_skipped", reason: "no_email" }));
    expect(JSON.stringify(h.logs)).not.toContain(BOB_PHONE);
  });

  it("requests off: the request email is skipped and the request still shows in the app", async () => {
    const ada = await seedUser(h);
    const to = await bob({ kind: "email", value: BOB_EMAIL });
    const linkId = await request(ada, to);
    const before = (await h.notifier.sent()).length;
    h.logs.length = 0;
    // Switched off after the notice was queued: the switch is read when it is sent.
    await h.deps().uow.run((r) => r.accounts.setNotificationPrefs(to, { requests: false }, new Date()));
    expect(await notifyRequestReceived(h.deps(), msg({ linkId }))).toEqual({ do: "complete" });
    expect((await h.notifier.sent()).length).toBe(before);
    expect(h.logs).toContainEqual({ event: "outbox.notify_skipped", topic: "notify.request_received", key: "k", reason: "turned_off" });
    const forYou = await h.deps().uow.run((r) => r.links.listForYou(to, new Date()));
    expect(forYou.map((x) => x.id)).toEqual([linkId]);
    // Another switch leaves this one alone, and back on sends again.
    await h.deps().uow.run((r) => r.accounts.setNotificationPrefs(to, { requests: true, limits: false }, new Date()));
    await notifyRequestReceived(h.deps(), msg({ linkId }));
    expect((await h.notifier.sent()).length).toBe(before + 1);
  });

  it("a request already paid, closed, expired or dismissed is not announced", async () => {
    const ada = await seedUser(h);
    const to = await bob({ kind: "email", value: BOB_EMAIL });
    const before = (await h.notifier.sent()).length;
    for (const over of [{ status: "paid" }, { status: "closed" }, { expires: "2020-01-01T00:00:00Z" }]) {
      expect(await notifyRequestReceived(h.deps(), msg({ linkId: await request(ada, to, over) }))).toEqual({ do: "complete" });
    }
    const dismissed = await request(ada, to);
    await h.t.owner`update payment_links set dismissed_at = now() where id = ${dismissed}`;
    expect(await notifyRequestReceived(h.deps(), msg({ linkId: dismissed }))).toEqual({ do: "complete" });
    expect((await h.notifier.sent()).length).toBe(before);
  });

  it("is kept and retried when the sender is unavailable", async () => {
    const linkId = await request(await seedUser(h), await bob({ kind: "email", value: BOB_EMAIL }));
    const down = h.deps({ notifier: { send: async () => ({ kind: "rejected", code: "PROVIDER_UNAVAILABLE", message: "x" }) } });
    expect(await notifyRequestReceived(down, msg({ linkId }))).toMatchObject({ do: "fail", maxAttempts: 5 });
  });

  it("a malformed payload or unknown link is dead-lettered at once", async () => {
    expect(await notifyRequestReceived(h.deps(), msg({ linkId: "nope" }))).toMatchObject({ do: "fail", maxAttempts: 1 });
    expect(await notifyRequestReceived(h.deps(), msg({ linkId: newId() }))).toMatchObject({ do: "fail", maxAttempts: 1 });
  });
});
