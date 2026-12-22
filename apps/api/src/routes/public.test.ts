import { PublicPricingResponse, PublicProfileResponse } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { seedMoneyConfig } from "../testing/money.js";
import { freshIp, giveWallet, json, signUpUser, signupTicket, useApi } from "../testing/harness.js";

const api = useApi();
const intent = (over: Record<string, unknown> = {}) => ({ payerName: "Chidi", amount: "10000000", ...over });

describe("public pricing", () => {
  it("is the config in effect, with no session, and exactly the allowed keys", async () => {
    await seedMoneyConfig(api);
    const res = await api.call("GET", "/v1/pricing", { ip: freshIp() });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(PublicPricingResponse.parse(body)).toEqual({
      feeBps: 80,
      minUsd: "1000000",
      quoteTtlSeconds: 60,
      tiers: [
        { tier: 1, dailyUsd: "200000000", open: true },
        { tier: 2, dailyUsd: "2000000000", open: true },
        { tier: 3, dailyUsd: "10000000000", open: false },
      ],
      tier2RequiresBvn: true,
    });
  });
});

describe("public profile", () => {
  it("has exactly the allowed keys and leaks nothing else", async () => {
    await signUpUser(api, "ada");
    const res = await api.call("GET", "/v1/public/ada");
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = PublicProfileResponse.parse(JSON.parse(text));
    expect(Object.keys(body).sort()).toEqual(["displayName", "identityVerified", "markSeed", "memberSince", "paymentsReceived", "username", "verifiedBank"]);
    expect(body).toMatchObject({ username: "ada", displayName: "Ada Okonkwo", verifiedBank: true, markSeed: "ada" });
    expect(body.memberSince).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/);
    expect(body.paymentsReceived).toBe(0);
    for (const secret of ["ada@example.com", "0123456789", "GTBank", "058", "ADA OKONKWO", "tier", "wallet"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("memberSince and paymentsReceived are null when hidden, and nothing else about the person appears", async () => {
    const ada = await signUpUser(api, "ada");
    const patch = await api.call("PATCH", "/v1/me/privacy", { cookie: ada.token, json: { showMemberSince: false, showPaymentsReceived: false } });
    expect(patch.status).toBe(200);
    const res = await api.call("GET", "/v1/public/ada");
    const text = await res.text();
    const body = PublicProfileResponse.parse(JSON.parse(text));
    expect(body).toEqual({ username: "ada", displayName: "Ada Okonkwo", verifiedBank: true, identityVerified: false, memberSince: null, paymentsReceived: null, markSeed: "ada" });
    for (const secret of [ada.userId, "GTBank", "0123456789", "ada@example.com", "balance"]) expect(text).not.toContain(secret);
  });

  it("public profile shows identityVerified for tier 2, and the JSON has no tier key", async () => {
    await signUpUser(api, "ada");
    const read = async () => {
      const text = await (await api.call("GET", "/v1/public/ada", { ip: freshIp() })).text();
      return { text, body: PublicProfileResponse.parse(JSON.parse(text)) };
    };
    expect((await read()).body.identityVerified).toBe(false);
    for (const tier of [2, 3]) {
      await api.composed.services.fakes?.users.setTier("ada", tier);
      const { text, body } = await read();
      expect(body.identityVerified).toBe(true);
      expect(Object.keys(body)).not.toContain("tier");
      expect(text).not.toMatch(/"tier"/);
    }
  });

  it("is case-insensitive; an unknown or malformed username is 404", async () => {
    await signUpUser(api, "ada");
    expect((await api.call("GET", "/v1/public/ADA")).status).toBe(200);
    expect((await api.call("GET", "/v1/public/nobody")).status).toBe(404);
    expect((await api.call("GET", "/v1/public/a b")).status).toBe(404);
  });
});

describe("public read limits", () => {
  it("the profile and username availability share the public-read limit of 60 per minute per IP", async () => {
    await signUpUser(api, "ada");
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) {
      const path = i % 2 === 0 ? "/v1/public/ada" : "/v1/username/someone/available";
      statuses.push((await api.call("GET", path, { ip })).status);
    }
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
    expect((await api.call("GET", "/v1/username/someone/available", { ip })).status).toBe(429);
    // Another address has its own bucket.
    expect((await api.call("GET", "/v1/public/ada", { ip: freshIp() })).status).toBe(200);
  });
});

describe("intents", () => {
  it("takes a link's slug, never its id: a mismatched amount is VALIDATION, a closed link CONFLICT, an unknown slug NOT_FOUND", async () => {
    const ada = await signUpUser(api, "ada");
    await giveWallet(api, ada.userId);
    const made = await json(await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "25000000" } }));
    const slug = String(made["slug"]);
    const post = (j: Record<string, unknown>) => api.call("POST", "/v1/public/ada/intents", { json: intent(j), ip: freshIp() });
    expect((await post({ slug, amount: "24000000" })).status).toBe(400);
    expect((await post({ slug: "zzzzzzzz", amount: "25000000" })).status).toBe(404);
    expect((await post({ linkId: String(made["id"]), amount: "25000000" })).status).toBe(200); // unknown keys are not link ids
    const ok = await post({ slug, amount: "25000000" });
    expect(ok.status).toBe(200);
    const [row] = await api.t.owner<{ link_id: string | null }[]>`select link_id from payer_intents where id = ${String((await json(ok))["intentId"])}`;
    expect(row?.link_id).toBe(String(made["id"]));
    await api.call("POST", `/v1/links/${String(made["id"])}/close`, { cookie: ada.token });
    expect((await post({ slug, amount: "25000000" })).status).toBe(409);
  });

  it("creates an intent with the payee's addresses only", async () => {
    const ada = await signUpUser(api, "ada");
    const addr = await giveWallet(api, ada.userId);
    const res = await api.call("POST", "/v1/public/ada/intents", { json: intent(), ip: freshIp() });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(Object.keys(body).sort()).toEqual(["addresses", "expiresAt", "intentId"]);
    expect(body["addresses"]).toEqual([{ chain: "base", address: addr }]);
  });

  it("a payee that cannot receive yet is 503; unknown payee 404; bad input 400", async () => {
    await signUpUser(api, "ada");
    expect((await api.call("POST", "/v1/public/ada/intents", { json: intent(), ip: freshIp() })).status).toBe(503);
    expect((await api.call("POST", "/v1/public/nobody/intents", { json: intent(), ip: freshIp() })).status).toBe(404);
    for (const bad of [{ amount: "1" }, { amount: "10.5" }, { payerName: "" }, { payerName: 5 }]) {
      expect((await api.call("POST", "/v1/public/ada/intents", { json: intent(bad), ip: freshIp() })).status).toBe(400);
    }
  });

  it("is limited to 20 per hour per IP", async () => {
    const ada = await signUpUser(api, "ada");
    const bob = await signUpUser(api, "bob");
    await giveWallet(api, ada.userId);
    await giveWallet(api, bob.userId);
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      const who = i < 11 ? "ada" : "bob"; // stays under each payee's own live-intent cap
      statuses.push((await api.call("POST", `/v1/public/${who}/intents`, { json: intent(), ip })).status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
    const [row] = await api.t.owner<{ n: number }[]>`select count(*)::int as n from payer_intents`;
    expect(row?.n).toBe(20);
    expect((await api.call("POST", "/v1/public/ada/intents", { json: intent(), ip: freshIp() })).status).toBe(200);
  });
});

describe("banks", () => {
  it("lists banks", async () => {
    const body = await json(await api.call("GET", "/v1/banks"));
    expect(body["banks"]).toEqual([
      { code: "058", name: "GTBank" },
      { code: "044", name: "Access Bank" },
    ]);
  });

  it("resolve: name for a good account, 422 unresolved, 503 unknown, 400 bad shape", async () => {
    const ip = freshIp();
    const ticket = await signupTicket(api);
    const go = (accountNumber: string, bankCode = "058") =>
      api.call("POST", "/v1/banks/resolve", { json: { bankCode, accountNumber }, ip, headers: { "x-settle-ticket": ticket } });
    const ok = await go("0123456789");
    expect(ok.status).toBe(200);
    expect(await json(ok)).toEqual({ accountName: "ADA OKONKWO" });
    expect((await go("1111111111")).status).toBe(422);
    expect((await go("0000000000")).status).toBe(503);
    expect((await go("12")).status).toBe(400);
  });

  it("resolve is limited to 10 per minute per IP", async () => {
    const ip = freshIp();
    const ticket = await signupTicket(api);
    const body = { bankCode: "058", accountNumber: "0123456789" };
    const go = (ipx: string) => api.call("POST", "/v1/banks/resolve", { json: body, ip: ipx, headers: { "x-settle-ticket": ticket } });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await go(ip)).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect((await json(await go(ip)))["error"]).toMatchObject({ code: "RATE_LIMITED" });
    expect((await go(freshIp())).status).toBe(200);
  });
});
