import { createLogger } from "@settle/observability";
import { FixedClock } from "@settle/fakes";
import { RecoveryResponse, RecoveryStatusResponse } from "@settle/contracts";
import { createApp } from "../app.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cookieOf, freshIp, json, ORIGIN, signUpUser, useApi } from "../testing/harness.js";
import { seedMoneyConfig } from "../testing/money.js";
import { ADA_BVN, ADA_NIN, knowAdaNin, NEW_EMAIL, recoverAda, recoveryCookieLine, recoveryStep, recoveryTokenOf, startRecovery } from "../testing/recovery.js";

const SECRET = "not-me-token-secret-0123456789abcdef";
const lines: string[] = [];
const api = useApi({ NOT_ME_TOKEN_SECRET: SECRET }, { logger: createLogger({ service: "api", env: "ci", sink: (l) => void lines.push(l) }) });
beforeEach(async () => {
  lines.length = 0;
  await seedMoneyConfig(api);
});
afterEach(async () => {
  await api.composed.services.fakes?.flags.reset();
});

/** A tiny JPEG: its magic bytes are all the use case checks. */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]);
function photos(): FormData {
  const f = new FormData();
  f.set("front", new Blob([JPEG], { type: "image/jpeg" }), "front.jpg");
  f.set("selfie", new Blob([JPEG], { type: "image/jpeg" }), "selfie.jpg");
  return f;
}
/** A multipart request through the app, with the harness's origin and forwarded address. */
async function multipart(path: string, form: FormData, o: { cookie: string; ip?: string }): Promise<Response> {
  const req = new Request(`http://localhost${path}`, { method: "POST", body: form });
  const headers = new Headers(req.headers);
  headers.set("cookie", o.cookie);
  headers.set("origin", "http://localhost:3000");
  headers.set("x-forwarded-for", o.ip ?? freshIp());
  return api.composed.app.request(path, { method: "POST", headers, body: await req.arrayBuffer() });
}

/**
 * RFC 6265 §5.1.4 path-match: does a cookie with `cookiePath` go with a request for `requestPath`?
 */
function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}
const cookiePathOf = (line: string): string => /;\s*Path=([^;]*)/i.exec(line)?.[1] ?? "/";

describe("the recovery cookie as a browser holds it", () => {
  it("path-match helper follows RFC 6265", () => {
    expect(pathMatches("/api/v1/recovery/bank", "/api/v1/recovery")).toBe(true);
    expect(pathMatches("/api/v1/recovery", "/api/v1/recovery")).toBe(true);
    expect(pathMatches("/api/v1/recoveryx", "/api/v1/recovery")).toBe(false);
    expect(pathMatches("/api/v1/recovery/bank", "/v1/recovery")).toBe(false);
  });

  it("a browser at /api/v1/recovery/... sends the cookie back on the next steps", async () => {
    await signUpUser(api, "ada");
    await knowAdaNin(api);
    // What the browser keeps: the cookie and the path it was set with. The proxy strips /api before the app.
    const jar: { value: string; path: string }[] = [];
    const browser = async (method: "GET" | "POST", browserPath: string, body?: unknown): Promise<Response> => {
      const sent = jar.filter((k) => pathMatches(browserPath, k.path)).map((k) => `settle_recovery=${k.value}`);
      const res = await api.call(method, browserPath.replace(/^\/api/, ""), { ...(body !== undefined ? { json: body } : {}), headers: sent.length ? { cookie: sent.join("; ") } : {} });
      for (const line of res.headers.getSetCookie().filter((l) => l.startsWith("settle_recovery="))) {
        const value = /^settle_recovery=([^;]*)/.exec(line)?.[1] ?? "";
        jar.splice(0, jar.length, ...(value ? [{ value, path: cookiePathOf(line) }] : []));
      }
      return res;
    };
    expect((await browser("POST", "/api/v1/recovery/start")).status).toBe(200);
    expect(jar).toHaveLength(1);
    const bank = await browser("POST", "/api/v1/recovery/bank", { bankCode: "058", accountNumber: "0123456789" });
    expect({ status: bank.status, body: await json(bank) }).toEqual({ status: 200, body: { step: "identity" } });
    const identity = await browser("POST", "/api/v1/recovery/identity", { kind: "nin", number: ADA_NIN });
    expect({ status: identity.status, body: await json(identity) }).toEqual({ status: 200, body: { step: "contact" } });
  });
});

describe("recovery routes", () => {
  it("every recovery step answers only { step }", async () => {
    const ada = await signUpUser(api, "ada");
    const { started, bank, identity, contact, verify } = await recoverAda(api);
    expect(RecoveryStatusResponse.parse(await started.json())).toEqual({ photo: true });
    const steps = [bank, identity, contact, verify];
    const bodies = await Promise.all(steps.map(async (r) => ({ status: r.status, body: RecoveryResponse.parse(await r.json()) })));
    expect(bodies).toEqual([
      { status: 200, body: { step: "identity" } },
      { status: 200, body: { step: "contact" } },
      { status: 200, body: { step: "verify" } },
      { status: 200, body: { step: "done" } },
    ]);
    // Done: the session is a cookie (never the body), it works, and the recovery cookie is cleared.
    const session = cookieOf(verify) ?? "";
    expect(session).not.toBe("");
    expect(recoveryCookieLine(verify)).toMatch(/Max-Age=0/);
    const me = await api.call("GET", "/v1/me", { cookie: session });
    expect(await json(me)).toMatchObject({ username: "ada" });
    // The old session was revoked by the recovery.
    expect((await api.call("GET", "/v1/me", { cookie: ada.token })).status).toBe(401);
  });

  it("a recovery response never contains a name or contact", async () => {
    const ada = await signUpUser(api, "ada");
    const texts: string[] = [];
    // Cookie values are random tokens: scanned without them, so a token can never spell a name by chance.
    const headers = (r: Response) => r.headers.getSetCookie().map((l) => l.replace(/=[^;]*/, "=<value>")).join("\n");
    const keep = async (r: Response) => void texts.push(`${headers(r)}\n${await r.text()}`);
    for (const r of Object.values(await recoverAda(api))) await keep(r);
    // The refusals too: a wrong step, a failed try, a used code.
    const { token } = await startRecovery(api);
    await keep(await recoveryStep(api, token, "contact", { contact: "someone@example.com" }));
    await keep(await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" }));
    await keep(await recoveryStep(api, token, "identity", { kind: "bvn", number: ADA_BVN }));
    await keep(await api.call("GET", "/v1/recovery", { headers: { cookie: `settle_recovery=${token}` } }));
    expect(texts.length).toBe(9);
    for (const text of texts) {
      for (const secret of ["Ada", "ADA", "Okonkwo", "OKONKWO", "ada@example.com", NEW_EMAIL, "ada.recovered", "someone@example.com", "a***@", "···", ada.userId, ADA_NIN, ADA_BVN, "0123456789", "userId", "attempt"]) {
        expect(text, secret).not.toContain(secret);
      }
    }
  });

  it("the recovery cookie is httpOnly, Strict and path-scoped", async () => {
    await signUpUser(api, "ada");
    const { token, res } = await startRecovery(api);
    const line = recoveryCookieLine(res) ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(line).toMatch(/; HttpOnly/);
    expect(line).toMatch(/; Secure/);
    expect(line).toMatch(/; SameSite=Strict/);
    expect(line).toMatch(/; Path=\/api\/v1\/recovery(;|$)/);
    // The attempt's 30 minutes, rounded down so the cookie never outlives it (the clock runs during the call).
    expect(line).toMatch(/; Max-Age=(1799|1800)(;|$)/);
    // The third failed try ends the attempt: the cookie is cleared with it, with the same path.
    await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" });
    const tries: Response[] = [];
    for (let i = 0; i < 3; i++) tries.push(await recoveryStep(api, token, "identity", { kind: "bvn", number: ADA_BVN }));
    const [first, , third] = tries;
    expect(recoveryCookieLine(first ?? new Response())).toBeUndefined(); // a failed try that does not end it keeps the cookie
    const last = third ?? new Response();
    expect((await json(last))["error"]).toMatchObject({ code: "RECOVERY_NO_MATCH", detail: { step: "dead" } });
    expect(recoveryCookieLine(last)).toMatch(/^settle_recovery=; Max-Age=0; Path=\/api\/v1\/recovery;/);
    // An ended attempt is RECOVERY_EXPIRED (410), and the cookie is cleared again.
    const after = await recoveryStep(api, token, "identity", { kind: "nin", number: ADA_NIN });
    expect(after.status).toBe(410);
    expect(recoveryCookieLine(after)).toMatch(/Max-Age=0/);
  });

  it("the cookie lasts exactly the attempt's 30 minutes on a fixed clock", async () => {
    const app = createApp({ ...api.composed.services, clock: new FixedClock(new Date()) });
    const res = await app.request("/v1/recovery/start", { method: "POST", headers: { origin: ORIGIN, "x-forwarded-for": freshIp() } });
    expect(res.status).toBe(200);
    expect(RecoveryStatusResponse.parse(await res.json())).toEqual({ photo: true });
    expect(recoveryCookieLine(res)).toMatch(/; Max-Age=1800;/);
  });

  it("with a configured PUBLIC_API_PREFIX the cookie path follows it, when set and when cleared", async () => {
    const services = api.composed.services;
    const app = createApp({ ...services, env: { ...services.env, publicApiPrefix: "/settle/api/v1" } });
    const call = (path: string, cookie?: string) =>
      app.request(path, { method: "POST", headers: { origin: ORIGIN, "x-forwarded-for": freshIp(), "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: "{}" });
    const started = await call("/v1/recovery/start");
    expect(recoveryCookieLine(started)).toMatch(/; Path=\/settle\/api\/v1\/recovery;/);
    // An unknown attempt is RECOVERY_EXPIRED: cleared on the same path.
    const gone = await app.request("/v1/recovery/identity", {
      method: "POST",
      headers: { origin: ORIGIN, "x-forwarded-for": freshIp(), "content-type": "application/json", cookie: "settle_recovery=unknown" },
      body: JSON.stringify({ kind: "nin", number: ADA_NIN }),
    });
    expect(gone.status).toBe(410);
    expect(recoveryCookieLine(gone)).toMatch(/^settle_recovery=; Max-Age=0; Path=\/settle\/api\/v1\/recovery;/);
  });

  it("a step without the cookie, or out of order, says so without naming the account", async () => {
    const none = await api.call("POST", "/v1/recovery/bank", { json: { bankCode: "058", accountNumber: "0123456789" } });
    expect(none.status).toBe(410);
    expect((await json(none))["error"]).toMatchObject({ code: "RECOVERY_EXPIRED" });
    const { token } = await startRecovery(api);
    const early = await recoveryStep(api, token, "verify", { code: "123456" });
    expect(early.status).toBe(409);
    const wrong = await recoveryStep(api, token, "contact", { contact: "someone@example.com" });
    expect(wrong.status).toBe(409);
    expect((await json(wrong))["error"]).toMatchObject({ code: "CONFLICT" });
    // A user id (or any other field) in a body is a 400.
    expect((await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789", userId: "x" })).status).toBe(400);
  });

  it("GET /v1/recovery answers the attempt's step for a reload, and nothing about the account", async () => {
    await signUpUser(api, "ada");
    await knowAdaNin(api);
    const { token } = await startRecovery(api);
    const status = async () => {
      const res = await api.call("GET", "/v1/recovery", { headers: { cookie: `settle_recovery=${token}` } });
      return { status: res.status, body: RecoveryStatusResponse.parse(await res.json()) };
    };
    expect(await status()).toEqual({ status: 200, body: { photo: true } }); // the bank form, as after start
    await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" });
    expect(await status()).toEqual({ status: 200, body: { step: "identity", photo: true } });
    await recoveryStep(api, token, "identity", { kind: "nin", number: ADA_NIN });
    expect(await status()).toEqual({ status: 200, body: { step: "contact", photo: true } });
    expect((await api.call("GET", "/v1/recovery")).status).toBe(410);
  });

  it("GET /v1/recovery clears the cookie once the attempt is done", async () => {
    await signUpUser(api, "ada");
    await knowAdaNin(api);
    const { token } = await startRecovery(api);
    const read = () => api.call("GET", "/v1/recovery", { headers: { cookie: `settle_recovery=${token}` } });
    const live = await read();
    expect(recoveryCookieLine(live)).toBeUndefined();
    await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" });
    await recoveryStep(api, token, "identity", { kind: "nin", number: ADA_NIN });
    await recoveryStep(api, token, "contact", { contact: NEW_EMAIL });
    const code = (await api.composed.services.fakes?.notifier.lastCode(NEW_EMAIL)) ?? "";
    expect(await json(await recoveryStep(api, token, "verify", { code }))).toEqual({ step: "done" });
    // A tab still holding the cookie reloads: done, and the cookie goes.
    const done = await read();
    expect(RecoveryStatusResponse.parse(await done.json())).toEqual({ step: "done", photo: true });
    expect(recoveryCookieLine(done)).toMatch(/^settle_recovery=; Max-Age=0; Path=\/api\/v1\/recovery;/);
  });

  it("a mobile client finishing a recovery gets the session as a cookie, never in the body", async () => {
    await signUpUser(api, "ada");
    await knowAdaNin(api);
    const { token } = await startRecovery(api);
    await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" });
    await recoveryStep(api, token, "identity", { kind: "nin", number: ADA_NIN });
    await recoveryStep(api, token, "contact", { contact: NEW_EMAIL });
    const code = (await api.composed.services.fakes?.notifier.lastCode(NEW_EMAIL)) ?? "";
    const res = await api.call("POST", "/v1/recovery/verify", { json: { code }, origin: null, headers: { cookie: `settle_recovery=${token}`, "x-settle-client": "mobile" } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe('{"step":"done"}');
    expect(RecoveryResponse.parse(JSON.parse(text))).toEqual({ step: "done" });
    expect(cookieOf(res)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("an account on Settle and one that is not answer the same failing sequence alike, step by step", async () => {
    await signUpUser(api, "ada");
    // Values masked; Max-Age to "0" or "live" (the clock runs between the two runs).
    const norm = async (r: Response) => ({
      status: r.status,
      body: await r.json(),
      cookies: r.headers.getSetCookie().map((l) => l.replace(/=[^;]*/, "=<v>").replace(/Max-Age=(\d+)/, (_, n: string) => `Max-Age=${n === "0" ? "0" : "live"}`)),
    });
    const run = async (accountBank: string) => {
      const out: unknown[] = [];
      const started = await api.call("POST", "/v1/recovery/start", { ip: freshIp() });
      const token = recoveryTokenOf(started) ?? "";
      out.push(await norm(started));
      out.push(await norm(await recoveryStep(api, token, "bank", { bankCode: accountBank, accountNumber: "0123456789" })));
      for (let i = 0; i < 3; i++) out.push(await norm(await recoveryStep(api, token, "identity", { kind: "bvn", number: ADA_BVN })));
      return out;
    };
    // 058/0123456789 is Ada's verified account; 044/0123456789 resolves at the bank but is on no Settle account.
    const mine = await run("058");
    const nobody = await run("044");
    expect(nobody).toEqual(mine);
    expect(mine.at(-1)).toMatchObject({ status: 422, body: { error: { code: "RECOVERY_NO_MATCH", detail: { step: "dead" } } } });
  });

  it("the recovery document step takes the photos as multipart and answers { step }", async () => {
    await signUpUser(api, "ada");
    const { token } = await startRecovery(api);
    await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" });
    const res = await multipart("/v1/recovery/document", photos(), { cookie: `settle_recovery=${token}` });
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 200, body: { step: "contact" } });
    // A missing photo is the use case's UPLOAD_INVALID, in its words.
    const { token: other } = await startRecovery(api);
    await recoveryStep(api, other, "bank", { bankCode: "058", accountNumber: "0123456789" });
    const f = new FormData();
    f.set("front", new Blob([JPEG]), "front.jpg");
    const bad = await multipart("/v1/recovery/document", f, { cookie: `settle_recovery=${other}` });
    expect(bad.status).toBe(422);
    expect((await json(bad))["error"]).toMatchObject({ code: "UPLOAD_INVALID" });
  });

  it("a provider whose document check reads no name offers no photo route: start and reload say so, and the route refuses (C1)", async () => {
    await signUpUser(api, "ada");
    const manifest = api.composed.services.kyc.manifest;
    const was = manifest.documentNames;
    manifest.documentNames = false;
    try {
      const started = await api.call("POST", "/v1/recovery/start", { ip: freshIp() });
      expect(RecoveryStatusResponse.parse(await started.json())).toEqual({ photo: false });
      const token = recoveryTokenOf(started) ?? "";
      const read = await api.call("GET", "/v1/recovery", { headers: { cookie: `settle_recovery=${token}` } });
      expect(RecoveryStatusResponse.parse(await read.json())).toEqual({ photo: false });
      await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" });
      const res = await multipart("/v1/recovery/document", photos(), { cookie: `settle_recovery=${token}` });
      const body = await json(res);
      expect(body["error"]).toMatchObject({ code: "VERIFICATION_UNAVAILABLE", detail: { kind: "document" } });
      expect(JSON.stringify(body)).not.toMatch(/Dojah|vendor/i);
      // Nothing was submitted: the attempt is still at the ID step, and a wrong number's words name no photo.
      const wrong = await recoveryStep(api, token, "identity", { kind: "bvn", number: "22222222222" });
      const refusal = (await json(wrong))["error"] as { code: string; message: string };
      expect(refusal.code).toBe("RECOVERY_NO_MATCH");
      expect(refusal.message).not.toContain("photo");
    } finally {
      manifest.documentNames = was;
    }
  });

  it("the recovery start limit answers RATE_LIMITED on the eleventh start in an hour", async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await api.call("POST", "/v1/recovery/start", { ip })).status);
    expect(statuses).toEqual(Array(10).fill(200));
    const eleventh = await api.call("POST", "/v1/recovery/start", { ip });
    expect(eleventh.status).toBe(429);
    expect((await json(eleventh))["error"]).toMatchObject({ code: "RATE_LIMITED", message: "Too many requests. Nothing was changed. Try again later." });
    expect(recoveryCookieLine(eleventh)).toBeUndefined();
    // Another address has its own bucket.
    expect((await api.call("POST", "/v1/recovery/start", { ip: freshIp() })).status).toBe(200);
  });

  it("the recovery identity and document routes share the kyc per-IP limit", async () => {
    const ada = await signUpUser(api, "ada");
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      statuses.push((await api.call("POST", "/v1/verify/id", { cookie: ada.token, json: { nin: "1", bvn: null }, ip })).status);
      statuses.push((await api.call("POST", "/v1/recovery/identity", { json: { kind: "nin", number: ADA_NIN }, ip })).status);
    }
    expect(statuses).not.toContain(429);
    const { token } = await startRecovery(api, freshIp());
    const res = await multipart("/v1/recovery/document", photos(), { cookie: `settle_recovery=${token}`, ip });
    expect(res.status).toBe(429);
    expect((await json(res))["error"]).toMatchObject({ code: "RATE_LIMITED" });
    // The same rule, the same bucket, for the signed-in routes too.
    expect((await api.call("POST", "/v1/verify/id", { cookie: ada.token, json: { nin: "1", bvn: null }, ip })).status).toBe(429);
    const upload = await multipart("/v1/verify/document", photos(), { cookie: `settle_session=${ada.token}`, ip });
    expect(upload.status).toBe(429);
    expect((await json(upload))["error"]).toMatchObject({ code: "RATE_LIMITED" });
    // Another address is not.
    expect((await api.call("POST", "/v1/recovery/identity", { json: { kind: "nin", number: ADA_NIN }, ip: freshIp() })).status).toBe(410);
  });

  it("recovery off answers RECOVERY_OFF and sets no cookie", async () => {
    await api.composed.services.fakes?.flags.set({ recoveryEnabled: false });
    const res = await api.call("POST", "/v1/recovery/start", { ip: freshIp() });
    expect(res.status).toBe(403);
    expect((await json(res))["error"]).toMatchObject({ code: "RECOVERY_OFF" });
    expect(recoveryCookieLine(res)).toBeUndefined();
  });
});

describe("push on a browser that recovers an account", () => {
  it("removes the devices of whoever was signed in there before", async () => {
    await signUpUser(api, "ada");
    // Bob needs a bank account of his own: two people on one account leave recovery unable to tell which is Ada.
    const bob = await signUpUser(api, "bob", "bob@example.com", "0800000001");
    await api.t.owner`insert into push_subscriptions (id, user_id, session_id, endpoint, p256dh, auth, created_at)
      select gen_random_uuid(), user_id, id, 'https://fcm.googleapis.com/fcm/send/bobs-browser', 'k', 'a', now() from sessions where user_id = ${bob.userId}`;
    expect(await api.t.owner`select 1 from push_subscriptions`).toHaveLength(1);

    await knowAdaNin(api);
    const { token } = await startRecovery(api);
    await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" });
    await recoveryStep(api, token, "identity", { kind: "nin", number: ADA_NIN });
    await recoveryStep(api, token, "contact", { contact: NEW_EMAIL });
    const code = await api.composed.services.fakes?.notifier.lastCode(NEW_EMAIL);
    // Ada finishes on the browser Bob is still signed in to.
    const res = await api.call("POST", "/v1/recovery/verify", { json: { code }, headers: { cookie: `settle_recovery=${token}; settle_session=${bob.token}` }, ip: freshIp() });
    expect(cookieOf(res)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(await api.t.owner`select 1 from push_subscriptions`).toHaveLength(0);
  });
});

describe("logging", () => {
  it("verify, recovery and not-me bodies are never logged", async () => {
    const ada = await signUpUser(api, "ada");
    lines.length = 0;
    await api.composed.services.fakes?.kyc.setIdentity("bvn", ADA_BVN, { first: "Ada", middle: null, last: "Okonkwo" });
    await api.composed.services.fakes?.kyc.setIdentity("nin", ADA_NIN, { first: "Ada", middle: null, last: "Okonkwo" });
    expect((await api.call("POST", "/v1/verify/id", { cookie: ada.token, json: { nin: ADA_NIN, bvn: ADA_BVN } })).status).toBe(200);
    const { verify } = await recoverAda(api);
    const code = await api.composed.services.fakes?.notifier.lastCode(NEW_EMAIL);
    const session = cookieOf(verify);
    const { token } = await startRecovery(api);
    await api.call("GET", "/v1/recovery", { headers: { cookie: `settle_recovery=${token}` } });
    await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" });
    await multipart("/v1/recovery/document", photos(), { cookie: `settle_recovery=${token}` });
    await multipart("/v1/verify/document", photos(), { cookie: `settle_session=${String(session)}` });
    await api.call("GET", `/v1/not-me/status?t=NOTMETOKENQUERY${token}`);
    await api.call("POST", "/v1/not-me", { json: { token: `NOTMETOKENBODY${token}` } });
    const raw = lines.join("\n");
    for (const secret of [ADA_NIN, ADA_BVN, NEW_EMAIL, "ada.recovered", "0123456789", token, "NOTMETOKEN", String(code), String(session), "Okonkwo", "OKONKWO"]) {
      expect(raw, secret).not.toContain(secret);
    }
    // Nor their masked forms: the redactor is a second line, never the reason nothing leaks.
    for (const masked of ["*******8902", "*******8901", "******6789", "***@", "+234******"]) expect(raw, masked).not.toContain(masked);
    // Every access-log line has exactly the logger's fields and the five request fields: no body, query or header.
    const access = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["event"] === "http.request");
    for (const line of access) {
      expect(Object.keys(line).sort()).toEqual(["env", "event", "level", "method", "ms", "requestId", "route", "service", "status", "ts"]);
    }
    // Each route is logged by its pattern only.
    const routes = access.map((l) => l["route"]);
    for (const r of [
      "/v1/verify/id",
      "/v1/verify/document",
      "/v1/recovery",
      "/v1/recovery/start",
      "/v1/recovery/bank",
      "/v1/recovery/identity",
      "/v1/recovery/document",
      "/v1/recovery/contact",
      "/v1/recovery/verify",
      "/v1/not-me/status",
      "/v1/not-me",
    ]) {
      expect(routes, r).toContain(r);
    }
  });
});
