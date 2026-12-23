import { createHash, createECDH, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { cookieOf, freshIp, json, signupTicket, signUpUser, useApi, type User } from "../testing/harness.js";

/** Fresh keys each run: nothing here is a real secret. */
function keypair() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const priv = Buffer.alloc(32);
  ecdh.getPrivateKey().copy(priv, 32 - ecdh.getPrivateKey().length);
  return { publicKey: ecdh.getPublicKey("base64url"), privateKey: priv.toString("base64url") };
}
const vapid = keypair();
const api = useApi({ WEB_PUSH_PUBLIC_KEY: vapid.publicKey, WEB_PUSH_PRIVATE_KEY: vapid.privateKey, WEB_PUSH_SUBJECT: "mailto:ops@example.test" });

let ada: User;
let bob: User;
beforeEach(async () => {
  ada = await signUpUser(api, "ada");
  bob = await signUpUser(api, "bob");
});

const PATH = "/v1/notifications/push";
const device = (name = "a") => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
  p256dh: keypair().publicKey,
  auth: randomBytes(16).toString("base64url"),
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const read = async (cookie: string) => json(await api.call("GET", "/v1/notifications", { cookie }));
/** As the browser sends it: with the mark of the person signed in, unless the body names one. */
const save = async (who: User, body: object, o: { origin?: string | null } = {}) =>
  api.call("POST", PATH, { cookie: who.token, json: { owner: (await read(who.token))["pushOwner"], ...body }, ...o });
const stored = () => api.t.owner<{ user_id: string; endpoint: string }[]>`select user_id, endpoint from push_subscriptions order by endpoint`;

/** Signs a person who already has an account in again, on a browser that holds `cookie`. */
async function signInOver(who: User, cookie: string): Promise<string> {
  const ip = freshIp();
  await api.call("POST", "/v1/auth/code", { json: { contact: who.email }, ip });
  const code = await api.composed.services.fakes?.notifier.lastCode(who.email);
  const res = await api.call("POST", "/v1/auth/verify", { json: { contact: who.email, code }, cookie, ip });
  const token = cookieOf(res);
  if (!token) throw new Error(`sign-in failed ${res.status}`);
  return token;
}

describe("push subscriptions", () => {
  it("gives the public key, and never the private one", async () => {
    const body = await read(ada.token);
    expect(body).toMatchObject({ pushKey: vapid.publicKey, pushHere: [] });
    expect(JSON.stringify(body)).not.toContain(vapid.privateKey);
  });

  it("names each person with a mark that is theirs alone, the same on every sign-in, and says nothing about them", async () => {
    const mark = (await read(ada.token))["pushOwner"] as string;
    expect(mark).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await read(await signInOver(ada, "")))["pushOwner"]).toBe(mark);
    expect((await read(bob.token))["pushOwner"]).not.toBe(mark);
    for (const known of [ada.userId, ada.username, ada.email]) expect(mark).not.toContain(known);
  });

  it("saves a device only for the person its mark names", async () => {
    const adas = (await read(ada.token))["pushOwner"];
    // The browser was about to restore Ada's choice when the person signed in there changed.
    const res = await save(bob, { ...device(), owner: adas });
    expect(res.status).toBe(400);
    expect(await stored()).toEqual([]);
    expect((await save(ada, { ...device(), owner: adas })).status).toBe(200);
    expect(await stored()).toHaveLength(1);
  });

  it("tells the browser to forget what it kept when the person signs out", async () => {
    const res = await api.call("POST", "/v1/auth/signout", { cookie: ada.token });
    expect(res.status).toBe(200);
    expect(res.headers.get("clear-site-data")).toBe('"storage"');
  });

  it("saves this session's device and names it only by hash", async () => {
    const d = device();
    const res = await save(ada, d);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ pushHere: [sha(d.endpoint)] });
    expect(JSON.stringify(body)).not.toContain(d.endpoint);
    expect(await stored()).toEqual([{ user_id: ada.userId, endpoint: d.endpoint }]);
    expect(await read(await signInOver(ada, ""))).toMatchObject({ pushHere: [] });
  });

  it("needs a session and, with a cookie, the app's own origin", async () => {
    const d = device();
    expect((await api.call("POST", PATH, { json: d })).status).toBe(401);
    expect((await api.call("DELETE", PATH, { json: { endpoint: d.endpoint } })).status).toBe(401);
    for (const origin of ["https://evil.example", null]) {
      expect((await save(ada, d, { origin })).status).toBe(403);
    }
    await save(ada, d);
    expect((await api.call("DELETE", PATH, { cookie: ada.token, json: { endpoint: d.endpoint }, origin: "https://evil.example" })).status).toBe(403);
    expect(await stored()).toHaveLength(1);
  });

  it("refuses an address that is not a push service's, and malformed keys, without repeating them", async () => {
    const d = device();
    const bad = [
      { ...d, endpoint: "http://fcm.googleapis.com/fcm/send/x" },
      { ...d, endpoint: "https://api:4000/v1/auth/signout" },
      { ...d, endpoint: "https://fcm.googleapis.com.evil.test/x" },
      { ...d, endpoint: `https://fcm.googleapis.com/${"x".repeat(2048)}` },
      { ...d, p256dh: "short" },
      { ...d, auth: `${d.auth}extra` },
      { ...d, userId: bob.userId },
    ];
    for (const body of bad) {
      const res = await save(ada, body);
      expect(res.status, JSON.stringify(body).slice(0, 120)).toBe(400);
      const text = await res.text();
      expect(text).not.toContain("evil.test");
      expect(text).not.toContain(d.auth);
    }
    expect(await stored()).toEqual([]);
  });

  it("moves an address another person registered to whoever registers it now", async () => {
    const d = device();
    await save(ada, d);
    await save(bob, d);
    expect(await stored()).toEqual([{ user_id: bob.userId, endpoint: d.endpoint }]);
    expect(await read(ada.token)).toMatchObject({ pushHere: [] });
  });

  it("removes only the person's own", async () => {
    const d = device();
    await save(ada, d);
    await api.call("DELETE", PATH, { cookie: bob.token, json: { endpoint: d.endpoint } });
    expect(await stored()).toHaveLength(1);
    const res = await api.call("DELETE", PATH, { cookie: ada.token, json: { endpoint: d.endpoint } });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ pushHere: [] });
    expect(await stored()).toEqual([]);
  });

  it("stops the earlier person's notifications when someone else signs in on the same browser", async () => {
    await save(ada, device("ada-browser"));
    const elsewhere = await signInOver(ada, "");
    await save({ ...ada, token: elsewhere }, device("ada-phone"));
    await signInOver(bob, ada.token);
    expect((await stored()).map((r) => r.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/ada-phone"]);
  });

  it("does the same when the browser's next person signs up", async () => {
    await save(ada, device());
    expect(await stored()).toHaveLength(1);
    const ticket = await signupTicket(api);
    const res = await api.call("POST", "/v1/signup", {
      json: { ticket, username: "carl", bankCode: "058", accountNumber: "0123456789" },
      cookie: ada.token,
      ip: freshIp(),
    });
    expect(res.status).toBe(200);
    expect(await stored()).toEqual([]);
  });

  it("shows the test routes what was pushed", async () => {
    const d = device();
    await api.composed.services.fakes?.push.send(d, { title: "t", body: "b", url: "http://localhost:3000/home", tag: "x", urgency: "low", ttlSeconds: 1 });
    const res = await api.call("GET", "/v1/_test/pushes");
    const { pushes } = (await res.json()) as { pushes: { endpoint: string }[] };
    expect(pushes.at(-1)).toMatchObject({ endpoint: d.endpoint, title: "t" });
  });
});
