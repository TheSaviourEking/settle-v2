import { createECDH, createHash, createHmac, randomBytes } from "node:crypto";
import { newId, ok, rejected, unknown, type Outcome } from "@settle/contracts";
import { createFakePush } from "@settle/fakes";
import { pushOn } from "@settle/persistence/testing";
import type { PushSender } from "@settle/ports";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { composeWorker } from "../compose.js";
import { runOutboxOnce } from "../loops/outbox.js";
import { enqueue, EMAIL, NOT_ME_SECRET, outboxRows, seedUser, testEnv, useWorker, type Harness } from "../testing/harness.js";
import { createWorker } from "../worker.js";

const h: Harness = useWorker();
// The fake senders keep what they were handed in the fake store, which outlives a test.
beforeEach(() => h.t.owner`truncate fake.kv`.then(() => undefined));

/** A request from Bob to Ada, with both its notices queued, as making one does. Ada has push on. */
async function asked(): Promise<{ ada: string; linkId: string }> {
  const ada = await seedUser(h);
  await h.t.owner`delete from outbox`;
  const bob = newId();
  await h.deps().uow.run((r) => r.accounts.insertUser({ id: bob, username: "bob", displayName: "Bob Okafor", now: new Date() }));
  const linkId = newId();
  await h.t.owner`insert into payment_links (id, user_id, slug, amount, status, requested_from)
    values (${linkId}, ${bob}, ${linkId.slice(-8)}, 25000000, 'open', ${ada})`;
  await pushOn(h.t, ada);
  await enqueue(h, "notify.request_received", linkId, { linkId });
  await enqueue(h, "notify.push", `request:${linkId}`, { event: "request", userId: ada, subjectId: linkId, at: new Date().toISOString() });
  return { ada, linkId };
}

const sender = (answer: () => Promise<Outcome<void>>) => ({ send: vi.fn<PushSender["send"]>(answer) });
const PUSH_ONLY = { only: ["notify.push"] };
const due = () => h.t.owner`update outbox set available_at = now() - interval '1 second' where status = 'pending'`;

describe("notify.push", () => {
  it("has a lane of its own: the main pass leaves it, the push pass takes nothing else", async () => {
    await asked();
    const push = createFakePush({ db: h.t.db });
    expect(await runOutboxOnce(h.deps({ push }), undefined, { except: ["notify.push"] })).toBe(1);
    expect(h.notifier.sent()).resolves.toHaveLength(1);
    expect((await outboxRows(h, "notify.push"))[0]).toMatchObject({ status: "pending", attempts: 0 });
    await enqueue(h, "notify.request_received", "another", { linkId: "nonsense" });
    expect(await runOutboxOnce(h.deps({ push }), undefined, PUSH_ONLY)).toBe(1); // fans out
    expect((await outboxRows(h)).find((r) => r.key === "another")).toMatchObject({ status: "pending", attempts: 0 });
    expect(await runOutboxOnce(h.deps({ push }), undefined, PUSH_ONLY)).toBe(1); // sends
    expect(await push.sent()).toHaveLength(1);
    expect((await push.sent())[0]).toMatchObject({ title: "Bob Okafor requested $25.00", url: "http://localhost:3000/requests" });
    expect((await outboxRows(h, "notify.push")).map((r) => r.status)).toEqual(["done", "done"]);
  });

  it("a dead push job never touches the email", async () => {
    await asked();
    const push = sender(async () => unknown("timeout"));
    for (let i = 0; i < 8; i++) {
      await due();
      await runOutboxOnce(h.deps({ push }));
    }
    const rows = await outboxRows(h);
    expect(rows.filter((r) => r.topic === "notify.push").map((r) => [r.status, r.attempts])).toEqual([["done", 0], ["dead", 5]]);
    expect(rows.find((r) => r.topic === "notify.request_received")).toMatchObject({ status: "done", attempts: 0 });
    expect(await h.notifier.sent()).toHaveLength(1);
    expect(JSON.stringify(h.logs)).not.toContain("fcm.googleapis.com");
    expect(JSON.stringify(h.logs)).not.toContain("Bob");
  });

  it("says at error level that our credentials were refused, without the address, and drops nothing", async () => {
    await asked();
    const push = sender(async () => rejected("PROVIDER_UNAVAILABLE", "push service refused our credentials (403)"));
    const errors: unknown[] = [];
    const log = { info: () => {}, warn: () => {}, error: (...a: unknown[]) => void errors.push(a), child: () => log };
    for (let i = 0; i < 2; i++) await runOutboxOnce(h.deps({ push, log }), undefined, PUSH_ONLY);
    expect(errors).toEqual([["push.credentials_refused", { topic: "notify.push", key: expect.stringMatching(/^request:/) }]]);
    expect(JSON.stringify(errors)).not.toContain("fcm.googleapis.com");
    expect(await h.t.owner`select 1 from push_subscriptions`).toHaveLength(1);
    expect((await outboxRows(h, "notify.push")).map((r) => r.status)).toEqual(["done", "done"]);
  });

  it("completes a job when push is not configured, and dead-letters a malformed one at once", async () => {
    await asked();
    await enqueue(h, "notify.push", "bad", { userId: 4 });
    await runOutboxOnce(h.deps({ push: undefined }), undefined, PUSH_ONLY);
    const rows = await outboxRows(h, "notify.push");
    expect(rows.find((r) => r.key === "bad")).toMatchObject({ status: "dead" });
    expect(rows.find((r) => r.key !== "bad")).toMatchObject({ status: "done" });
  });

  it("a push service that never answers holds up no email", async () => {
    const { ada } = await asked();
    let calls = 0;
    const push: PushSender = { send: () => (calls++, new Promise(() => {})) };
    const worker = createWorker(h.deps({ push, outboxIntervalMs: 20, handlerTimeoutMs: 1_500 }));
    try {
      await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5_000 });
      await h.deps().uow.run((r) => r.accounts.getProfile(ada));
      const second = newId();
      await h.t.owner`insert into payment_links (id, user_id, slug, amount, status, requested_from)
        select ${second}, user_id, ${second.slice(-8)}, amount, 'open', requested_from from payment_links limit 1`;
      await enqueue(h, "notify.request_received", second, { linkId: second });
      await vi.waitFor(async () => expect(await h.notifier.sent()).toHaveLength(2), { timeout: 1_000 });
    } finally {
      await worker.stop();
    }
    expect((await h.notifier.sent())[0]).toMatchObject({ to: EMAIL });
  });
});

describe("composeWorker push wiring", () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const webPush = { publicKey: ecdh.getPublicKey("base64url"), privateKey: ecdh.getPrivateKey("base64url"), subject: "mailto:ops@example.test" };
  const device = { endpoint: "https://fcm.googleapis.com/fcm/send/x", p256dh: webPush.publicKey, auth: randomBytes(16).toString("base64url") };
  const message = { title: "t", body: "b", url: "http://localhost:3000/home", tag: "x", urgency: "low" as const, ttlSeconds: 1 };

  async function compose(over: Partial<ReturnType<typeof testEnv>>) {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 201 }));
    const { deps, close } = await composeWorker({ ...testEnv(h.t.ownerUrl), ...over }, { db: h.t.db, fetch });
    return { deps, close, fetch };
  }

  it("without keys there is no sender", async () => {
    const { deps, close } = await compose({});
    expect(deps.push).toBeUndefined();
    await close();
  });

  it("local and ci with fake providers record pushes; nothing leaves", async () => {
    const { deps, close, fetch } = await compose({ webPush });
    await deps.push?.send(device, message);
    expect(await createFakePush({ db: h.t.db }).sent()).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
    await close();
  });

  it("staging on fake providers sends real pushes", async () => {
    const { deps, close, fetch } = await compose({
      webPush,
      settleEnv: "staging",
      siteOrigin: "https://s.example.test",
      piiKeys: { current: "k1", keys: { k1: Buffer.alloc(32, 1) }, order: ["k1"] },
    });
    expect(await deps.push?.send(device, message)).toEqual(ok(undefined));
    expect(fetch).toHaveBeenCalledWith(device.endpoint, expect.objectContaining({ redirect: "manual" }));
    expect(deps.siteOrigin).toBe("https://s.example.test");
    await close();
  });
});

describe("notify.push for a new sign-in", () => {
  it("links to the page that signs that device out, with the worker's own secret", async () => {
    const ada = await seedUser(h);
    await h.t.owner`delete from outbox`;
    await pushOn(h.t, ada);
    const sessionId = newId();
    const token = createHmac("sha256", NOT_ME_SECRET).update(`device:${sessionId}`).digest("base64url");
    await h.t.owner`insert into sessions (id, user_id, token_sha256, user_agent, expires_at, not_me_sha256)
      values (${sessionId}, ${ada}, ${sessionId}, 'ua', '2100-01-01', ${createHash("sha256").update(token).digest("hex")})`;
    await enqueue(h, "notify.push", `new_device:${sessionId}`, { event: "new_device", userId: ada, subjectId: sessionId, at: new Date().toISOString() });
    const push = createFakePush({ db: h.t.db });
    await runOutboxOnce(h.deps({ push }), undefined, PUSH_ONLY);
    await runOutboxOnce(h.deps({ push }), undefined, PUSH_ONLY);
    expect((await push.sent()).map((m) => m.url)).toEqual([`http://localhost:3000/not-me/device?t=${token}`]);
    expect(JSON.stringify(await outboxRows(h))).not.toContain(token);
  });
});
