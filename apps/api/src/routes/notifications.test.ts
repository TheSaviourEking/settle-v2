import { beforeEach, describe, expect, it } from "vitest";
import { json, signUpUser, useApi, type User } from "../testing/harness.js";

const api = useApi();
const DEFAULTS = { requests: true, limits: true, statement: true, hideAmounts: false, hasEmail: true };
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
    expect(await json(await patch({ limits: false, statement: false, hideAmounts: true }))).toEqual({ requests: false, limits: false, statement: false, hideAmounts: true, hasEmail: true });
    expect(await read(ada)).toEqual({ requests: false, limits: false, statement: false, hideAmounts: true, hasEmail: true });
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
});
