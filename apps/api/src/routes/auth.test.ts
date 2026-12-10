import { MeResponse } from "@settle/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { cookieOf, freshIp, giveWallet, json, ORIGIN, signUpUser, signupTicket, useApi } from "../testing/harness.js";
import { seedMoneyConfig } from "../testing/money.js";

const api = useApi();
// /me reads the feature flags; every table is truncated per test.
beforeEach(() => seedMoneyConfig(api));

async function signIn(email: string, ip = freshIp()) {
  await api.call("POST", "/v1/auth/code", { json: { contact: email }, ip });
  const code = await api.composed.services.fakes?.notifier.lastCode(email);
  return api.call("POST", "/v1/auth/verify", { json: { contact: email, code }, ip });
}

describe("calm failure when the code cannot be sent", () => {
  it.each([
    ["unknown", { kind: "unknown" as const, evidence: "timeout" }],
    ["rejected", { kind: "rejected" as const, code: "NOTIFY_REJECTED", message: "VENDOR_TEXT" }],
  ])("a %s send is a 503 PROVIDER_UNAVAILABLE with no vendor text", async (_n, outcome) => {
    const services = api.composed.services;
    const real = services.notifier;
    services.notifier = { send: async () => outcome };
    try {
      const res = await api.call("POST", "/v1/auth/code", { json: { contact: "ada@example.com" }, ip: freshIp() });
      expect(res.status).toBe(503);
      expect(await json(res)).toEqual({ error: { code: "PROVIDER_UNAVAILABLE", message: "Temporarily unavailable. Try again." } });
    } finally {
      services.notifier = real;
    }
  });
});

describe("sessions", () => {
  it("GET /me without session is 401", async () => {
    const res = await api.call("GET", "/v1/me");
    expect(res.status).toBe(401);
    expect(await json(res)).toEqual({ error: { code: "UNAUTHENTICATED", message: expect.any(String) } });
  });

  it("forged cookie value is 401", async () => {
    const ada = await signUpUser(api, "ada");
    for (const forged of ["not-a-session", ada.userId, Buffer.alloc(32, 7).toString("base64url")]) {
      expect((await api.call("GET", "/v1/me", { cookie: forged })).status).toBe(401);
      expect((await api.call("GET", "/v1/me", { bearer: forged })).status).toBe(401);
    }
    // The V1 hole: an unsigned userId cookie must mean nothing.
    const res = await api.call("GET", "/v1/me", { headers: { cookie: `userId=${ada.userId}` } });
    expect(res.status).toBe(401);
  });

  it("signup creates the account and /me reports it, with money as micro-units plus display", async () => {
    const ada = await signUpUser(api, "ada");
    const res = await api.call("GET", "/v1/me", { cookie: ada.token });
    expect(res.status).toBe(200);
    const me = MeResponse.parse(await res.json());
    expect(me).toEqual({
      username: "ada",
      displayName: "Ada Okonkwo",
      tier: 1,
      walletStatus: "pending",
      balance: "0",
      display: "$0.00",
      canWithdraw: false,
      frozen: false,
      locked: false,
      moneyOutLockedUntil: null,
      paused: { sends: false, payouts: false },
    });
    expect(Object.keys(me).sort()).toEqual(["balance", "canWithdraw", "display", "displayName", "frozen", "locked", "moneyOutLockedUntil", "paused", "tier", "username", "walletStatus"]);
  });

  it("bearer works for mobile and is exempt from the origin check", async () => {
    const ada = await signUpUser(api, "ada");
    const res = await api.call("GET", "/v1/me", { bearer: ada.token });
    expect(res.status).toBe(200);
    const post = await api.call("POST", "/v1/links", {
      bearer: ada.token,
      origin: null,
      json: { amount: "5000000" },
    });
    expect(post.status).toBe(200);
  });

  it("cookie flags are HttpOnly, Secure, SameSite=Lax", async () => {
    const email = "ada@example.com";
    await signUpUser(api, "ada", email);
    const res = await signIn(email);
    const body = await json(res);
    expect(body).toEqual({ kind: "session" });
    const set = res.headers.get("set-cookie") ?? "";
    expect(set).toMatch(/^settle_session=/);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/Secure/i);
    expect(set).toMatch(/SameSite=Lax/i);
    expect(set).toMatch(/Path=\//);
    expect(set).toMatch(/Max-Age=2592000/);
  });

  it("mobile clients ask for the token in the body instead of a cookie", async () => {
    const email = "ada@example.com";
    await signUpUser(api, "ada", email);
    const ip = freshIp();
    await api.call("POST", "/v1/auth/code", { json: { contact: email }, ip });
    const code = await api.composed.services.fakes?.notifier.lastCode(email);
    const res = await api.call("POST", "/v1/auth/verify", {
      json: { contact: email, code },
      ip,
      origin: null,
      headers: { "x-settle-client": "mobile" },
    });
    const body = await json(res);
    expect(body["kind"]).toBe("session");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect((await api.call("GET", "/v1/me", { bearer: String(body["token"]) })).status).toBe(200);
  });

  it("signup never returns a user id, to the web or to mobile", async () => {
    const web = await api.call("POST", "/v1/signup", {
      json: { ticket: await signupTicket(api), username: "ada", bankCode: "058", accountNumber: "0123456789" },
      ip: freshIp(),
    });
    expect(web.status).toBe(200);
    expect(await json(web)).toEqual({ kind: "session" });
    expect(cookieOf(web)).toBeTruthy();
    const mobile = await api.call("POST", "/v1/signup", {
      json: { ticket: await signupTicket(api), username: "bob", bankCode: "058", accountNumber: "0123456789" },
      ip: freshIp(),
      origin: null,
      headers: { "x-settle-client": "mobile" },
    });
    const body = await json(mobile);
    expect(Object.keys(body).sort()).toEqual(["kind", "token"]);
    expect((await api.call("GET", "/v1/me", { bearer: String(body["token"]) })).status).toBe(200);
  });

  it("sign-out revokes only this session and clears the cookie", async () => {
    const email = "ada@example.com";
    const first = await signUpUser(api, "ada", email);
    const second = cookieOf(await signIn(email)) ?? "";
    expect(second).not.toBe("");

    const out = await api.call("POST", "/v1/auth/signout", { cookie: first.token });
    expect(out.status).toBe(200);
    const cleared = out.headers.get("set-cookie") ?? "";
    expect(cleared).toMatch(/settle_session=;/);
    expect(cleared).toMatch(/Max-Age=0/);

    expect((await api.call("GET", "/v1/me", { cookie: first.token })).status).toBe(401);
    expect((await api.call("GET", "/v1/me", { cookie: second })).status).toBe(200);
  });

  it("cookie-authenticated POST needs Origin equal to WEB_ORIGIN", async () => {
    const ada = await signUpUser(api, "ada");
    const body = { amount: "5000000" };
    for (const origin of [null, "https://evil.example", `${ORIGIN}.evil.example`]) {
      const res = await api.call("POST", "/v1/links", { cookie: ada.token, origin, json: body });
      expect(res.status).toBe(403);
      expect((await json(res))["error"]).toMatchObject({ code: "FORBIDDEN" });
    }
    expect((await api.call("POST", "/v1/auth/signout", { cookie: ada.token, origin: "https://evil.example" })).status).toBe(403);
    expect((await api.call("GET", "/v1/me", { cookie: ada.token })).status).toBe(200);
    expect((await api.call("POST", "/v1/links", { cookie: ada.token, json: body })).status).toBe(200);
  });

  it("public POSTs reject a foreign Origin when one is sent, and accept none", async () => {
    const json1 = { contact: "x@example.com" };
    expect((await api.call("POST", "/v1/auth/code", { json: json1, origin: "https://evil.example" })).status).toBe(403);
    expect((await api.call("POST", "/v1/auth/code", { json: json1, origin: null })).status).toBe(200);
    const bank = { bankCode: "058", accountNumber: "0123456789" };
    expect((await api.call("POST", "/v1/banks/resolve", { json: bank, origin: "https://evil.example" })).status).toBe(403);
    expect((await api.call("POST", "/v1/signup", { json: {}, origin: "https://evil.example" })).status).toBe(403);
  });
});

describe("sign-in and sign-up", () => {
  it("wrong code is CODE_INVALID (400); malformed input is VALIDATION (400)", async () => {
    const ip = freshIp();
    await api.call("POST", "/v1/auth/code", { json: { contact: "ada@example.com" }, ip });
    const bad = await api.call("POST", "/v1/auth/verify", { json: { contact: "ada@example.com", code: "000000" }, ip });
    expect(bad.status).toBe(400);
    expect((await json(bad))["error"]).toMatchObject({ code: "CODE_INVALID" });
    const shape = await api.call("POST", "/v1/auth/verify", { json: { contact: 5 }, ip });
    expect(shape.status).toBe(400);
    expect((await json(shape))["error"]).toMatchObject({ code: "VALIDATION" });
    const notJson = await api.call("POST", "/v1/auth/code", { body: "{nope", headers: { "content-type": "application/json" }, ip });
    expect(notJson.status).toBe(400);
    const email = await api.call("POST", "/v1/auth/code", { json: { contact: "not-a-contact" }, ip });
    expect(email.status).toBe(400);
  });

  it("a taken username is 409 USERNAME_TAKEN; an invalid one is 400", async () => {
    await signUpUser(api, "ada");
    const ip = freshIp();
    await api.call("POST", "/v1/auth/code", { json: { contact: "bob@example.com" }, ip });
    const code = await api.composed.services.fakes?.notifier.lastCode("bob@example.com");
    const v = await json(await api.call("POST", "/v1/auth/verify", { json: { contact: "bob@example.com", code }, ip }));
    const clash = await api.call("POST", "/v1/signup", {
      json: { ticket: v["ticket"], username: "ada", bankCode: "058", accountNumber: "0123456789" },
      ip,
    });
    expect(clash.status).toBe(409);
    expect((await json(clash))["error"]).toMatchObject({ code: "USERNAME_TAKEN" });
    const bad = await api.call("POST", "/v1/signup", {
      json: { ticket: v["ticket"], username: "admin", bankCode: "058", accountNumber: "0123456789" },
      ip,
    });
    expect(bad.status).toBe(400);
  });

  it("an unresolvable bank account is 422; a bank timeout is 503", async () => {
    const ip = freshIp();
    await api.call("POST", "/v1/auth/code", { json: { contact: "bob@example.com" }, ip });
    const code = await api.composed.services.fakes?.notifier.lastCode("bob@example.com");
    const v = await json(await api.call("POST", "/v1/auth/verify", { json: { contact: "bob@example.com", code }, ip }));
    const send = (accountNumber: string) =>
      api.call("POST", "/v1/signup", { json: { ticket: v["ticket"], username: "bob", bankCode: "058", accountNumber }, ip });
    expect((await send("1111111111")).status).toBe(422);
    expect((await send("0000000000")).status).toBe(503);
  });

  it("the username availability check", async () => {
    await signUpUser(api, "ada");
    const avail = async (u: string) => (await json(await api.call("GET", `/v1/username/${u}/available`)))["available"];
    expect(await avail("ada")).toBe(false);
    expect(await avail("ADA")).toBe(false);
    expect(await avail("zed")).toBe(true);
    expect(await avail("admin")).toBe(false);
    expect(await avail("x")).toBe(false);
  });

  it("at most 3 codes per contact per 15 minutes is RATE_LIMITED (429)", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await api.call("POST", "/v1/auth/code", { json: { contact: "ada@example.com" }, ip: freshIp() })).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it("POST /signup is limited to 10 per hour per IP", async () => {
    const ip = freshIp();
    const body = { ticket: "nope", username: "ada", bankCode: "058", accountNumber: "0123456789" };
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await api.call("POST", "/v1/signup", { json: body, ip })).status);
    expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect((await api.call("POST", "/v1/signup", { json: body, ip: freshIp() })).status).toBe(400);
  });

  it("wallet status follows provisioning", async () => {
    const ada = await signUpUser(api, "ada");
    await giveWallet(api, ada.userId);
    const me = await json(await api.call("GET", "/v1/me", { cookie: ada.token }));
    expect(me["walletStatus"]).toBe("ready");
  });
});
