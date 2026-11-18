import { newId, ok, rejected } from "@settle/contracts";
import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { testSurface } from "../app.js";
import type { Fakes } from "../types.js";
import { freshIp, json, signUpUser, signupTicket, useApi } from "../testing/harness.js";

const bank = { bankCode: "058", accountNumber: "0123456789" };

describe("public reads", () => {
  const api = useApi({ ENABLE_TEST_ROUTES: "false" });

  // Seed the user and session directly: these tests are about the public reads, not sign-in.
  async function payee() {
    const id = newId();
    const token = randomBytes(32).toString("base64url");
    await api.t.owner`insert into users (id, username, display_name, wallet_status) values (${id}, 'ada', 'Ada Okonkwo', 'ready')`;
    await api.t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('base', ${"0x" + "a".repeat(40)}, ${id}, 'a1')`;
    await api.t.owner`insert into sessions (id, user_id, token_sha256, user_agent, expires_at)
      values (${newId()}, ${id}, ${createHash("sha256").update(token).digest("hex")}, 'test', now() + interval '1 day')`;
    return { userId: id, token };
  }

  it("intent status is public and returns only status", async () => {
    await payee();
    const made = await json(await api.call("POST", "/v1/public/ada/intents", { json: { payerName: "Chidi", amount: "10000000" }, ip: freshIp() }));
    const res = await api.call("GET", `/v1/public/intents/${String(made["intentId"])}`, { ip: freshIp() });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ status: "waiting" });
  });

  it("link lookup returns only amount, display, note, status, expiresAt", async () => {
    const ada = await payee();
    const link = await json(await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000", note: "lunch" } }));
    const res = await api.call("GET", `/v1/public/ada/links/${String(link["slug"])}`, { ip: freshIp() });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ amount: "5000000", display: "$5.00", note: "lunch", status: "open", expiresAt: null });
  });

  it("link lookup is 404 for an unknown user, an unknown slug, and another user's link", async () => {
    const ada = await payee();
    await api.t.owner`insert into users (id, username, display_name) values (${newId()}, 'bob', 'Bob')`;
    const link = await json(await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000" } }));
    const slug = String(link["slug"]);
    for (const path of [`/v1/public/nobody/links/${slug}`, "/v1/public/ada/links/zzzzzzzz", "/v1/public/ada/links/bad", `/v1/public/bob/links/${slug}`]) {
      expect((await api.call("GET", path, { ip: freshIp() })).status, path).toBe(404);
    }
  });

  it("intent status and link lookup share a limit of 60 per minute per IP", async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) {
      const path = i % 2 === 0 ? "/v1/public/intents/0192f0a0-0000-7000-8000-000000000001" : "/v1/public/ada/links/zzzzzzzz";
      statuses.push((await api.call("GET", path, { ip })).status);
    }
    expect(statuses.slice(0, 60).every((s) => s === 404)).toBe(true);
    expect(statuses[60]).toBe(429);
    expect((await api.call("GET", "/v1/public/intents/0192f0a0-0000-7000-8000-000000000001", { ip: freshIp() })).status).toBe(404);
  });

  it("receipt lookups are limited to 60 per minute per IP", async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await api.call("GET", "/v1/receipts/STL-0000-0000", { ip })).status);
    expect(statuses.slice(0, 60).every((s) => s === 404)).toBe(true);
    expect(statuses[60]).toBe(429);
  });
});

describe("mobile token mode", () => {
  const api = useApi();
  it("is refused with 400 when an Origin header is present, and the CORS allow-list omits it", async () => {
    await signUpUser(api, "ada", "ada@example.com");
    const ip = freshIp();
    await api.call("POST", "/v1/auth/code", { json: { contact: "ada@example.com" }, ip });
    const code = await api.composed.services.fakes?.notifier.lastCode("ada@example.com");
    const res = await api.call("POST", "/v1/auth/verify", { json: { contact: "ada@example.com", code }, ip, headers: { "x-settle-client": "mobile" } });
    expect(res.status).toBe(400);
    expect((await json(res))["error"]).toMatchObject({ code: "VALIDATION" });
    expect(res.headers.get("set-cookie")).toBeNull();
    const pre = await api.composed.app.request("/v1/auth/verify", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:3000", "access-control-request-method": "POST", "access-control-request-headers": "x-settle-client" },
    });
    expect(pre.headers.get("access-control-allow-headers") ?? "").not.toMatch(/x-settle-client/i);
  });
});

describe("bank resolve gate", () => {
  const api = useApi();
  it("needs a session or a live signup ticket, otherwise 401", async () => {
    expect((await api.call("POST", "/v1/banks/resolve", { json: bank, ip: freshIp() })).status).toBe(401);
    expect((await api.call("POST", "/v1/banks/resolve", { json: bank, ip: freshIp(), headers: { "x-settle-ticket": "bogus" } })).status).toBe(401);
    const ada = await signUpUser(api, "ada");
    expect((await api.call("POST", "/v1/banks/resolve", { json: bank, ip: freshIp(), bearer: ada.token })).status).toBe(200);
    expect((await api.call("POST", "/v1/banks/resolve", { json: bank, ip: freshIp(), cookie: ada.token })).status).toBe(200);
    const ticket = await signupTicket(api);
    expect((await api.call("POST", "/v1/banks/resolve", { json: bank, ip: freshIp(), headers: { "x-settle-ticket": ticket } })).status).toBe(200);
  });

  it("an unauthenticated request is gated before it is rate-counted", async () => {
    const ip = freshIp();
    await api.call("POST", "/v1/banks/resolve", { json: bank, ip });
    expect((await api.t.owner`select 1 from rate_events where bucket like 'route:banks_resolve%'`).length).toBe(0);
  });

  it("GET /banks is cached for 10 minutes", async () => {
    const s = api.composed.services;
    const original = s.banks;
    let calls = 0;
    s.banks = { ...original, banks: async () => (calls++, ok([{ code: "058", name: "GTBank" }])) };
    try {
      await api.call("GET", "/v1/banks");
      await api.call("GET", "/v1/banks");
      expect(calls).toBe(1);
    } finally {
      s.banks = original;
    }
  });
});

describe("provider text never reaches clients", () => {
  const api = useApi();
  it("a provider rejection message is replaced by a fixed message and logged", async () => {
    const s = api.composed.services;
    const original = s.banks;
    const logged: unknown[] = [];
    const log = s.log;
    s.log = (m, e) => logged.push([m, e]);
    s.banks = { ...original, resolveAccount: async () => rejected("BANK_ACCOUNT_UNRESOLVED", "ZENITH-INTERNAL-7731 upstream said no") };
    try {
      const ticket = await signupTicket(api);
      const res = await api.call("POST", "/v1/banks/resolve", { json: bank, ip: freshIp(), headers: { "x-settle-ticket": ticket } });
      expect(res.status).toBe(422);
      const text = await res.text();
      expect(text).not.toContain("ZENITH");
      expect(JSON.parse(text).error.code).toBe("BANK_ACCOUNT_UNRESOLVED");
      expect(JSON.stringify(logged)).toContain("ZENITH-INTERNAL-7731");
    } finally {
      s.banks = original;
      if (log) s.log = log;
      else delete s.log;
    }
  });
});

describe("test surface fails closed", () => {
  const fakes = {} as Fakes;
  const deps = (env: Record<string, unknown>) => ({ fakes, env }) as unknown as Parameters<typeof testSurface>[0];
  it("is undefined in production, without the flag, or with real providers", () => {
    expect(testSurface(deps({ providers: "fake", settleEnv: "production", nodeEnv: "development", enableTestRoutes: true }))).toBeUndefined();
    expect(testSurface(deps({ providers: "fake", settleEnv: "local", enableTestRoutes: false }))).toBeUndefined();
    expect(testSurface(deps({ providers: "real", settleEnv: "local", enableTestRoutes: true }))).toBeUndefined();
    for (const settleEnv of ["local", "ci", "staging"]) {
      expect(testSurface(deps({ providers: "fake", settleEnv, enableTestRoutes: true })), settleEnv).toBe(fakes);
    }
  });
  it("NODE_ENV is build mode only: production builds still serve test routes on a local SETTLE_ENV", () => {
    expect(testSurface(deps({ providers: "fake", settleEnv: "local", nodeEnv: "production", enableTestRoutes: true }))).toBe(fakes);
  });
});

describe("fake providers without ENABLE_TEST_ROUTES", () => {
  const api = useApi({ ENABLE_TEST_ROUTES: "false" });
  it("register no test routes", async () => {
    expect((await api.call("GET", "/v1/_test/last-code?contact=a@example.com")).status).toBe(404);
    expect((await api.call("POST", "/v1/_test/chain/emit", { json: { to: "0x1", amount: "1" } })).status).toBe(404);
  });
});
