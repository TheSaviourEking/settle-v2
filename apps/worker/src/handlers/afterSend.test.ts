import { newId, ok, rejected, unknown } from "@settle/contracts";
import type { Notifier } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { runOutboxOnce } from "../loops/outbox.js";
import { enqueue, outboxRows, seedUser, useWorker } from "../testing/harness.js";
import type { WorkerDeps } from "../types.js";
import { NOTIFY_MAX_ATTEMPTS } from "./notifyPaymentReceived.js";
import { SECURITY_RECOVERY_MAX_ATTEMPTS } from "./notifySecurity.js";

const h = useWorker();
const DOWN = rejected("PROVIDER_UNAVAILABLE", "sender refused our credentials (401)");

async function only(topic: string, payload: (userId: string) => unknown | Promise<unknown>): Promise<void> {
  const userId = await seedUser(h);
  await h.t.owner`delete from outbox`;
  await enqueue(h, topic, "k", await payload(userId));
}
/** Runs one attempt with this outcome and answers the row. */
async function attempt(send: Notifier["send"], over: Partial<WorkerDeps> = {}) {
  await h.t.owner`update outbox set available_at = now()`;
  await runOutboxOnce(h.deps({ notifier: { send }, ...over }));
  return (await outboxRows(h))[0];
}

async function savedAddress(userId: string): Promise<string> {
  const id = newId();
  const at = new Date("2026-11-20T09:00:00Z");
  await h.deps().uow.run(async (r) => {
    await r.withdrawAddresses.insertPending({ id, userId, chain: "base", address: "0x12cdef0000000000000000000000000000aaab34", label: null, screenedAt: at, createdAt: at });
    await r.withdrawAddresses.activate(userId, id, at, at);
  });
  return id;
}

/** Every kind of notice whose data can be read from a bare account. */
const NOTICES: Array<[string, string, (userId: string) => unknown | Promise<unknown>]> = [
  ["money", "notify.payment_received", (userId) => ({ userId, depositId: null, serial: null, amount: "1000000", payerName: null })],
  ["security", "notify.security", async (userId) => ({ template: "withdraw_address_added", userId, addressId: await savedAddress(userId), channel: "email" })],
];

describe("a sender that is unavailable", () => {
  it.each(NOTICES)("a %s notice is kept, sent once the sender is back, and never dropped", async (_kind, topic, payload) => {
    await only(topic, payload);
    expect(await attempt(async () => DOWN)).toMatchObject({ status: "pending", attempts: 1, last_error: "sender unavailable" });
    const sent: string[] = [];
    expect(await attempt(async (m) => (sent.push(m.template), ok(undefined)))).toMatchObject({ status: "done" });
    expect(sent).toHaveLength(1);
  });

  it.each(NOTICES)("a %s notice is dead-lettered with its alert once its attempts run out", async (_kind, topic, payload) => {
    await only(topic, payload);
    await h.t.owner`update outbox set attempts = ${NOTIFY_MAX_ATTEMPTS - 1}`;
    h.logs.length = 0;
    expect(await attempt(async () => DOWN)).toMatchObject({ status: "dead", attempts: NOTIFY_MAX_ATTEMPTS });
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "outbox.dead_letter", topic }));
  });

  it("an account notice alerts a person when it dies, after the long budget", async () => {
    const captured: unknown[] = [];
    const reporter = { capture: (e: unknown, c?: unknown) => void captured.push([String(e), c]), message: () => {} } as never;
    await only("notify.security", (userId) => ({ template: "account_unfrozen", userId, unfrozenAt: "2026-12-08T10:00:00.000Z" }));
    expect(await attempt(async () => DOWN, { reporter })).toMatchObject({ status: "pending", attempts: 1 });
    await h.t.owner`update outbox set attempts = ${SECURITY_RECOVERY_MAX_ATTEMPTS - 1}`;
    expect(await attempt(async () => DOWN, { reporter })).toMatchObject({ status: "dead" });
    expect(captured).toEqual([["Error: security notice dead-lettered", expect.objectContaining({ template: "account_unfrozen" })]]);
  });

  it.each(NOTICES)("a %s notice refused for its own sake is final, as before", async (_kind, topic, payload) => {
    await only(topic, payload);
    h.logs.length = 0;
    expect(await attempt(async () => rejected("NOTIFY_REJECTED", "bad address"))).toMatchObject({ status: "done", attempts: 0 });
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "outbox.notify_rejected", topic }));
  });

  it.each(NOTICES)("a %s notice with an unknown outcome is still retried", async (_kind, topic, payload) => {
    await only(topic, payload);
    expect(await attempt(async () => unknown("timeout"))).toMatchObject({ status: "pending", attempts: 1 });
  });
});
