import { beforeEach, describe, expect, it } from "vitest";
import { json, signUpUser, useApi, type User } from "../testing/harness.js";

const api = useApi();
const DEFAULTS = { requests: true, limits: true, statement: true, hideAmounts: false, hasEmail: true, pushKey: null, pushHere: [], pushOwner: null };
let ada: User;
let bob: User;
beforeEach(async () => {
  ada = await signUpUser(api, "ada");
  bob = await signUpUser(api, "bob");
});

const read = async (who: User) => json(await api.call("GET", "/v1/notifications", { cookie: who.token }));
const patch = (body: unknown, who = ada) => api.call("PATCH", "/v1/notifications", { cookie: who.token, json: body });

describe("notification routes", () => {
  it("need a session", async () => {
    expect((await api.call("GET", "/v1/notifications")).status).toBe(401);
    expect((await api.call("PATCH", "/v1/notifications", { json: { requests: false } })).status).toBe(401);
  });

  it("answers the defaults, then what was saved, for the signed-in person only", async () => {
    expect(await read(ada)).toEqual(DEFAULTS);
    const res = await patch({ requests: false });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ...DEFAULTS, requests: false });
    expect(await json(await patch({ limits: false, statement: false, hideAmounts: true }))).toEqual({ ...DEFAULTS, requests: false, limits: false, statement: false, hideAmounts: true });
    expect(await read(ada)).toEqual({ ...DEFAULTS, requests: false, limits: false, statement: false, hideAmounts: true });
    expect(await read(bob)).toEqual(DEFAULTS);
  });

  it("says when the account has no email for these messages to go to", async () => {
    const carl = await signUpUser(api, "carl", "+2348030000001");
    expect(await read(carl)).toEqual({ ...DEFAULTS, hasEmail: false });
    expect(await json(await patch({ limits: false }, carl))).toEqual({ ...DEFAULTS, limits: false, hasEmail: false });
  });

  it("money or security cannot be turned off", async () => {
    for (const body of [{ hasEmail: true, requests: false }, { money: false }, { security: false }, { requests: false, security: false }, { requests: "no" }, { userId: bob.userId, requests: false }, {}]) {
      expect((await patch(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await read(ada)).toEqual(DEFAULTS);
    expect(await read(bob)).toEqual(DEFAULTS);
  });

  it("limits how often one person changes them, whichever way they do", async () => {
    const cookie = ada.token;
    const endpoint = "https://fcm.googleapis.com/fcm/send/x";
    const push = { endpoint, p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22), owner: "o".repeat(43) };
    for (let i = 0; i < 20; i++) {
      expect((await patch({ requests: i % 2 === 0 })).status).toBe(200);
      expect((await api.call("POST", "/v1/notifications/push", { cookie, json: push })).status).toBe(400);
      expect((await api.call("DELETE", "/v1/notifications/push", { cookie, json: { endpoint } })).status).toBe(200);
    }
    expect((await patch({ requests: true })).status).toBe(429);
    expect((await api.call("POST", "/v1/notifications/push", { cookie, json: push })).status).toBe(429);
    expect((await api.call("DELETE", "/v1/notifications/push", { cookie, json: { endpoint } })).status).toBe(429);
    // Reading is not limited, nothing was changed, and nobody else is held back.
    expect(await read(ada)).toEqual({ ...DEFAULTS, requests: false });
    expect((await patch({ requests: false }, bob)).status).toBe(200);
  });

  it("with no push keys, offers none and saves none", async () => {
    const device = { endpoint: "https://fcm.googleapis.com/fcm/send/x", p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22), owner: "o".repeat(43) };
    expect((await api.call("POST", "/v1/notifications/push", { cookie: ada.token, json: device })).status).toBe(400);
    expect(await api.t.owner`select 1 from push_subscriptions`).toHaveLength(0);
  });
});
