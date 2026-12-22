import { createECDH, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createWebPush } from "./index.js";

/** Fresh keys each run: nothing here is a real secret. */
function keypair() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { publicKey: ecdh.getPublicKey("base64url"), privateKey: ecdh.getPrivateKey("base64url") };
}
const vapid = { ...keypair(), subject: "mailto:ops@example.test" };
const device = { endpoint: "https://fcm.googleapis.com/fcm/send/device-1", p256dh: keypair().publicKey, auth: randomBytes(16).toString("base64url") };
const message = { title: "You got paid", body: "Your balance is up to date.", url: "https://app.example.test/home", tag: "paid-1", urgency: "high" as const, ttlSeconds: 600 };

const answer = (status: number) => vi.fn<typeof fetch>(async () => new Response(null, { status }));
type Sent = RequestInit & { headers: Record<string, string>; body: Uint8Array; signal: AbortSignal };
const calls = (f: ReturnType<typeof answer>) => f.mock.calls as unknown as [string, Sent][];
function call(f: ReturnType<typeof answer>): [string, Sent] {
  const [first] = calls(f);
  if (!first) throw new Error("nothing was sent");
  return first;
}

describe("createWebPush", () => {
  it("posts an encrypted, signed message to the device's endpoint", async () => {
    const fetch = answer(201);
    await expect(createWebPush({ ...vapid, fetch }).send(device, message)).resolves.toEqual({ kind: "ok", value: undefined });
    const [url, init] = call(fetch);
    expect(url).toBe(device.endpoint);
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ TTL: "600", Urgency: "high", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream" });
    const body = Buffer.from(init.body);
    expect(body.length).toBeGreaterThan(0);
    expect(body.includes("You got paid")).toBe(false);
    const [, token = "", key] = /^vapid t=([^,]+), k=(.+)$/.exec(init.headers.Authorization ?? "") ?? [];
    expect(key).toBe(vapid.publicKey);
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as unknown;
    expect(claims).toMatchObject({ aud: "https://fcm.googleapis.com", sub: vapid.subject });
  });

  it("never follows a redirect and always has a deadline", async () => {
    const fetch = answer(201);
    await createWebPush({ ...vapid, fetch }).send(device, message);
    const [, init] = call(fetch);
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("gives one tag one topic, so a later notice replaces an undelivered earlier one", async () => {
    const fetch = answer(201);
    const sender = createWebPush({ ...vapid, fetch });
    for (const tag of ["cashout-a", "cashout-a", "cashout-b"]) await sender.send(device, { ...message, tag });
    const topics = calls(fetch).map(([, init]) => init.headers.Topic);
    expect(topics[0]).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(topics[1]).toBe(topics[0]);
    expect(topics[2]).not.toBe(topics[0]);
  });

  it.each([
    [404, "rejected", "PUSH_GONE"],
    [410, "rejected", "PUSH_GONE"],
    [401, "rejected", "PROVIDER_UNAVAILABLE"],
    [403, "rejected", "PROVIDER_UNAVAILABLE"],
    [400, "rejected", "NOTIFY_REJECTED"],
    [413, "rejected", "NOTIFY_REJECTED"],
    [301, "rejected", "NOTIFY_REJECTED"],
  ])("maps %i to %s %s", async (status, kind, code) => {
    await expect(createWebPush({ ...vapid, fetch: answer(status) }).send(device, message)).resolves.toMatchObject({ kind, code });
  });

  it.each([429, 500, 503])("treats %i as unknown", async (status) => {
    await expect(createWebPush({ ...vapid, fetch: answer(status) }).send(device, message)).resolves.toMatchObject({ kind: "unknown" });
  });

  it("treats a timeout or a network failure as unknown, without the endpoint in the reason", async () => {
    const hang = vi.fn<typeof fetch>(
      (_u, init) =>
        new Promise((_r, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason as Error));
        }),
    );
    const slow = await createWebPush({ ...vapid, fetch: hang, timeoutMs: 20 }).send(device, message);
    expect(slow).toMatchObject({ kind: "unknown" });
    const down = vi.fn<typeof fetch>(async () => Promise.reject(new TypeError(`getaddrinfo ${device.endpoint}`)));
    const failed = await createWebPush({ ...vapid, fetch: down }).send(device, message);
    expect(failed).toMatchObject({ kind: "unknown" });
    expect(JSON.stringify([slow, failed])).not.toContain("device-1");
  });

  it("rejects keys it cannot encrypt to, without calling out or repeating them", async () => {
    const fetch = answer(201);
    const bad = { ...device, p256dh: `B${"A".repeat(86)}` };
    const out = await createWebPush({ ...vapid, fetch }).send(bad, message);
    expect(out).toMatchObject({ kind: "rejected", code: "NOTIFY_REJECTED" });
    expect(JSON.stringify(out)).not.toContain(bad.p256dh);
    expect(fetch).not.toHaveBeenCalled();
  });
});
