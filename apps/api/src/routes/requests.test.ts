import { RequestsResponse } from "@settle/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { json, signUpUser, useApi, type User } from "../testing/harness.js";

const api = useApi();
let ada: User;
let bob: User;
beforeEach(async () => {
  ada = await signUpUser(api, "ada");
  bob = await signUpUser(api, "bob");
});

const request = (body: Record<string, unknown>, who = ada) => api.call("POST", "/v1/links", { cookie: who.token, json: { amount: "20000000", ...body } });

describe("request routes", () => {
  it("need a session", async () => {
    expect((await api.call("GET", "/v1/requests")).status).toBe(401);
    expect((await api.call("POST", "/v1/requests/x/dismiss")).status).toBe(401);
  });

  it("POST /links takes requestFrom as a username, never a user id", async () => {
    expect((await request({ requestFrom: "bob", note: "lunch" })).status).toBe(200);
    expect((await request({ requestFrom: bob.userId })).status).toBe(400);
    expect((await request({ requestFrom: "nobody" })).status).toBe(400);
    expect((await request({ requestFrom: "ada" })).status).toBe(400);
  });

  it("lists what I asked for and what is asked of me; only the requested person can dismiss", async () => {
    const made = await json(await request({ requestFrom: "bob", note: "lunch" }));
    const mine = RequestsResponse.parse(await json(await api.call("GET", "/v1/requests", { cookie: ada.token })));
    expect(mine.sent).toEqual([expect.objectContaining({ id: made["id"], amount: "20000000", display: "$20.00", status: "waiting", requestedFrom: { username: "bob", displayName: "Ada Okonkwo" } })]);
    const text = await (await api.call("GET", "/v1/requests", { cookie: bob.token })).text();
    const theirs = RequestsResponse.parse(JSON.parse(text));
    expect(theirs.forYou).toEqual([expect.objectContaining({ id: made["id"], from: { username: "ada", displayName: "Ada Okonkwo" }, amount: "20000000" })]);
    for (const secret of [ada.userId, bob.userId]) expect(text).not.toContain(secret);
    expect((await api.call("POST", `/v1/requests/${String(made["id"])}/dismiss`, { cookie: ada.token })).status).toBe(404);
    expect(await json(await api.call("POST", `/v1/requests/${String(made["id"])}/dismiss`, { cookie: bob.token }))).toEqual({ dismissed: true });
    expect((await json(await api.call("GET", "/v1/requests", { cookie: bob.token })))["forYou"]).toEqual([]);
    expect((await api.call("POST", "/v1/requests/not-a-uuid/dismiss", { cookie: bob.token })).status).toBe(404);
  });
});
