import { createLogger } from "@settle/observability";
import { RecoveryResponse } from "@settle/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cookieOf, freshIp, json, signUpUser, useApi } from "../testing/harness.js";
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

describe("recovery routes", () => {
  it("every recovery step answers only { step }", async () => {
    const ada = await signUpUser(api, "ada");
    const { started, bank, identity, contact, verify } = await recoverAda(api);
    expect(await json(started)).toEqual({});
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
    expect(line).toMatch(/; Path=\/v1\/recovery(;|$)/);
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
    expect(recoveryCookieLine(last)).toMatch(/^settle_recovery=; Max-Age=0; Path=\/v1\/recovery/);
    // An ended attempt is RECOVERY_EXPIRED (410), and the cookie is cleared again.
    const after = await recoveryStep(api, token, "identity", { kind: "nin", number: ADA_NIN });
    expect(after.status).toBe(410);
    expect(recoveryCookieLine(after)).toMatch(/Max-Age=0/);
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
      return { status: res.status, body: await json(res) };
    };
    expect(await status()).toEqual({ status: 200, body: {} }); // the bank form, as after start
    await recoveryStep(api, token, "bank", { bankCode: "058", accountNumber: "0123456789" });
    expect(await status()).toEqual({ status: 200, body: { step: "identity" } });
    await recoveryStep(api, token, "identity", { kind: "nin", number: ADA_NIN });
    expect(await status()).toEqual({ status: 200, body: { step: "contact" } });
    expect((await api.call("GET", "/v1/recovery")).status).toBe(410);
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

  it("the recovery start limit answers RATE_LIMITED on the eleventh start in an hour", async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await api.call("POST", "/v1/recovery/start", { ip })).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    const eleventh = await api.call("POST", "/v1/recovery/start", { ip });
    expect(statuses[10]).toBe(429);
    expect((await json(eleventh))["error"]).toMatchObject({ code: "RATE_LIMITED" });
    expect(recoveryTokenOf(eleventh)).toBeUndefined();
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
    // The same rule, the same bucket, for the signed-in route too.
    expect((await api.call("POST", "/v1/verify/id", { cookie: ada.token, json: { nin: "1", bvn: null }, ip })).status).toBe(429);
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
    await api.call("GET", `/v1/not-me/status?t=NOTMETOKENQUERY${token}`);
    await api.call("POST", "/v1/not-me", { json: { token: `NOTMETOKENBODY${token}` } });
    const raw = lines.join("\n");
    for (const secret of [ADA_NIN, ADA_BVN, NEW_EMAIL, "ada.recovered", "0123456789", token, "NOTMETOKEN", String(code), String(session), "Okonkwo", "OKONKWO"]) {
      expect(raw, secret).not.toContain(secret);
    }
    // Each route is logged by its pattern only.
    const routes = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["event"] === "http.request").map((l) => l["route"]);
    for (const r of ["/v1/verify/id", "/v1/recovery/start", "/v1/recovery/bank", "/v1/recovery/identity", "/v1/recovery/contact", "/v1/recovery/verify", "/v1/not-me/status", "/v1/not-me"]) {
      expect(routes, r).toContain(r);
    }
  });
});
