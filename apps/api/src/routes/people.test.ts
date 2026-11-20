import { PersonResponse, RecentPeopleResponse } from "@settle/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { giveWallet, json, signUpUser, useApi, type User } from "../testing/harness.js";
import { fund, seedMoneyConfig, stepUpCode } from "../testing/money.js";

const api = useApi();
let ada: User;
let bob: User;
let bobAddress = "";

beforeEach(async () => {
  await seedMoneyConfig(api);
  ada = await signUpUser(api, "ada");
  bob = await signUpUser(api, "bob");
  await giveWallet(api, ada.userId);
  bobAddress = await giveWallet(api, bob.userId);
  await api.t.owner`update users set display_name = 'Tunde Bakare' where id = ${bob.userId}`;
});

describe("GET /v1/people/:username", () => {
  it("needs a session", async () => {
    expect((await api.call("GET", "/v1/people/bob")).status).toBe(401);
    expect((await api.call("GET", "/v1/people/recent")).status).toBe(401);
  });

  it("GET /people/:username never returns a user id or address", async () => {
    const res = await api.call("GET", "/v1/people/@Bob", { cookie: ada.token });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(PersonResponse.parse(JSON.parse(text))).toEqual({ username: "bob", displayName: "Tunde Bakare", verifiedBank: true });
    for (const secret of [bob.userId, bobAddress, bobAddress.slice(2), "bob@example.com", "0123456789", "GTBank", "wallet", "userId"]) expect(text).not.toContain(secret);
  });

  it("refuses an unknown or malformed username, yourself, and someone whose wallet is not ready", async () => {
    const code = async (path: string, who = ada) => {
      const res = await api.call("GET", path, { cookie: who.token });
      return [res.status, ((await json(res))["error"] as { code: string }).code];
    };
    expect(await code("/v1/people/nobody")).toEqual([404, "RECIPIENT_NOT_FOUND"]);
    expect(await code("/v1/people/a%20b")).toEqual([404, "RECIPIENT_NOT_FOUND"]);
    expect(await code("/v1/people/ada")).toEqual([422, "CANNOT_SEND_TO_SELF"]);
    await api.t.owner`update users set wallet_status = 'pending' where id = ${bob.userId}`;
    expect(await code("/v1/people/bob")).toEqual([409, "RECIPIENT_NOT_READY"]);
  });

  it("lookups are limited to 30 per minute per user, found or not, so usernames cannot be enumerated", async () => {
    for (let i = 0; i < 30; i++) expect((await api.call("GET", `/v1/people/nobody${i}`, { cookie: ada.token })).status).toBe(404);
    expect((await api.call("GET", "/v1/people/bob", { cookie: ada.token })).status).toBe(429);
    // Per user: someone else is not limited, and the limit is not shared with other routes.
    expect((await api.call("GET", "/v1/people/ada", { cookie: bob.token })).status).toBe(200);
    expect((await api.call("GET", "/v1/people/recent", { cookie: ada.token })).status).toBe(200);
  });
});

describe("GET /v1/people/recent", () => {
  it("lists the people the user has sent to, and nobody else's", async () => {
    expect(await json(await api.call("GET", "/v1/people/recent", { cookie: ada.token }))).toEqual({ people: [] });
    await fund(api, ada.userId, "100");
    const q = await json(await api.call("POST", "/v1/sends/quotes", { cookie: ada.token, json: { username: "bob", amount: "10000000" } }));
    const quoteId = String(q["quoteId"]);
    const code = await stepUpCode(api, ada, "send", quoteId);
    expect((await api.call("POST", "/v1/sends", { cookie: ada.token, json: { quoteId, code } })).status).toBe(201);
    const text = await (await api.call("GET", "/v1/people/recent", { cookie: ada.token })).text();
    const recent = RecentPeopleResponse.parse(JSON.parse(text));
    expect(recent.people).toEqual([expect.objectContaining({ username: "bob", displayName: "Tunde Bakare" })]);
    for (const secret of [bob.userId, bobAddress]) expect(text).not.toContain(secret);
    expect(await json(await api.call("GET", "/v1/people/recent", { cookie: bob.token }))).toEqual({ people: [] });
  });
});
