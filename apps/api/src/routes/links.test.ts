import { describe, expect, it } from "vitest";
import { json, signUpUser, useApi } from "../testing/harness.js";
import { seedMoneyConfig } from "../testing/money.js";

const api = useApi();

describe("links", () => {
  it("routes reject a body with userId: nothing is created", async () => {
    const ada = await signUpUser(api, "ada");
    const bob = await signUpUser(api, "bob");
    for (const extra of [{ userId: bob.userId }, { user_id: bob.userId }]) {
      const res = await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000", note: "lunch", ...extra } });
      expect(res.status).toBe(400);
      expect((await json(res))["error"]).toMatchObject({ code: "VALIDATION" });
    }
    expect(await api.t.owner`select 1 from payment_links`).toHaveLength(0);
    const ok = await json(await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000", note: "lunch" } }));
    const rows = await api.t.owner<{ user_id: string }[]>`select user_id from payment_links where id = ${String(ok["id"])}`;
    expect(rows).toEqual([{ user_id: ada.userId }]);
  });

  it("query and params cannot select another user either", async () => {
    await seedMoneyConfig(api); // /me reads the flags
    const ada = await signUpUser(api, "ada");
    const bob = await signUpUser(api, "bob");
    await api.call("POST", "/v1/links", { cookie: bob.token, json: { amount: "7000000" } });
    const mine = await json(await api.call("GET", `/v1/links?userId=${bob.userId}`, { cookie: ada.token }));
    expect(mine["links"]).toEqual([]);
    const me = await json(await api.call("GET", `/v1/me?userId=${bob.userId}`, { cookie: ada.token }));
    expect(me["username"]).toBe("ada");
  });

  it("lists own links with money as micro-units plus display, and no user ids", async () => {
    const ada = await signUpUser(api, "ada");
    await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000", note: "lunch" } });
    const list = await json(await api.call("GET", "/v1/links", { cookie: ada.token }));
    const links = list["links"] as Array<Record<string, unknown>>;
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ amount: "5000000", display: "$5.00", note: "lunch", status: "open", expiresAt: null });
    expect(Object.keys(links[0] ?? {}).sort()).toEqual(["amount", "display", "expiresAt", "id", "note", "slug", "status"]);
  });

  it("validates input: amount under $1, empty link, bad expiry", async () => {
    const ada = await signUpUser(api, "ada");
    for (const body of [{ amount: "999999" }, {}, { amount: "1.5" }, { amount: "5000000", expiresAt: "yesterday" }, { amount: "5000000", expiresAt: "2001-01-01T00:00:00Z" }]) {
      const res = await api.call("POST", "/v1/links", { cookie: ada.token, json: body });
      expect(res.status).toBe(400);
      expect((await json(res))["error"]).toMatchObject({ code: "VALIDATION" });
    }
  });

  it("forwards the application's own validation message", async () => {
    const ada = await signUpUser(api, "ada");
    const res = await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "999999" } });
    expect((await json(res))["error"]).toEqual({ code: "VALIDATION", message: "Amount must be at least $1" });
  });

  it("closes own link; another user's link is 404", async () => {
    const ada = await signUpUser(api, "ada");
    const bob = await signUpUser(api, "bob");
    const link = await json(await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000" } }));
    const id = String(link["id"]);
    expect((await api.call("POST", `/v1/links/${id}/close`, { cookie: bob.token })).status).toBe(404);
    expect((await api.call("POST", `/v1/links/${id}/close`, { cookie: ada.token })).status).toBe(200);
    expect((await api.call("POST", "/v1/links/not-a-uuid/close", { cookie: ada.token })).status).toBe(404);
    const list = await json(await api.call("GET", "/v1/links", { cookie: ada.token }));
    expect((list["links"] as Array<{ status: string }>)[0]?.status).toBe("closed");
  });

  it("every link route needs a session", async () => {
    expect((await api.call("GET", "/v1/links")).status).toBe(401);
    expect((await api.call("POST", "/v1/links", { json: { amount: "5000000" } })).status).toBe(401);
    expect((await api.call("POST", "/v1/links/x/close")).status).toBe(401);
    expect((await api.call("GET", "/v1/activity")).status).toBe(401);
  });
});

describe("POST /links rate limits", () => {
  it("creating links is limited per user", async () => {
    const ada = await signUpUser(api, "ada");
    const bob = await signUpUser(api, "bob");
    for (let i = 0; i < 30; i++) expect((await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000" } })).status).toBe(200);
    const res = await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000" } });
    expect([res.status, ((await json(res))["error"] as { code: string }).code]).toEqual([429, "RATE_LIMITED"]);
    expect((await api.call("POST", "/v1/links", { cookie: bob.token, json: { amount: "5000000" } })).status).toBe(200); // per user
  });

  it("a request names a username, so it spends the same per-user lookup budget as /people", async () => {
    const ada = await signUpUser(api, "ada");
    await signUpUser(api, "bob");
    for (let i = 0; i < 30; i++) expect((await api.call("GET", `/v1/people/nobody${i}`, { cookie: ada.token })).status).toBe(404);
    const res = await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000", requestFrom: "bob" } });
    expect(res.status).toBe(429);
    expect(await api.t.owner`select 1 from payment_links`).toHaveLength(0);
    // A link that names no one does not look anyone up.
    expect((await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000" } })).status).toBe(200);
  });

  it("a fourth request to the same person in a day is refused with a clear message", async () => {
    const ada = await signUpUser(api, "ada");
    await signUpUser(api, "bob");
    await api.t.owner`update users set display_name = 'Bob Okafor' where username = 'bob'`;
    for (let i = 0; i < 3; i++) expect((await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000", requestFrom: "bob" } })).status).toBe(200);
    const res = await api.call("POST", "/v1/links", { cookie: ada.token, json: { amount: "5000000", requestFrom: "bob" } });
    expect(res.status).toBe(429);
    expect((await json(res))["error"]).toMatchObject({ code: "RATE_LIMITED", message: "You've asked Bob Okafor a few times today. Nothing was changed. Try again tomorrow." });
    expect(await api.t.owner`select 1 from outbox where topic = 'notify.request_received'`).toHaveLength(3);
  });
});
