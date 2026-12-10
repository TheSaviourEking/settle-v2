import { MeResponse, PrivacyResponse } from "@settle/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, signUpUser, useApi } from "../testing/harness.js";
import { seedMoneyConfig } from "../testing/money.js";

const api = useApi();
beforeEach(async () => {
  await seedMoneyConfig(api);
  await api.composed.services.fakes?.flags.set({ withdrawalsEnabled: false });
});
// The overlay outlives a test: cleared even when one fails.
afterEach(async () => {
  await api.composed.services.fakes?.flags.reset();
});

describe("GET /v1/me canWithdraw", () => {
  it("is true only at Tier 2 or above with withdrawals on", async () => {
    const ada = await signUpUser(api, "ada");
    const me = async () => MeResponse.parse(await json(await api.call("GET", "/v1/me", { cookie: ada.token }))).canWithdraw;
    expect(await me()).toBe(false);
    await api.composed.services.fakes?.flags.set({ withdrawalsEnabled: true });
    expect(await me()).toBe(false); // Tier 1
    await api.composed.services.fakes?.users.setTier("ada", 2);
    expect(await me()).toBe(true);
    await api.composed.services.fakes?.flags.set({ withdrawalsEnabled: false });
    expect(await me()).toBe(false);
  });
});

describe("privacy routes", () => {
  it("need a session and the web origin", async () => {
    expect((await api.call("GET", "/v1/me/privacy")).status).toBe(401);
    expect((await api.call("PATCH", "/v1/me/privacy", { json: { showMemberSince: false } })).status).toBe(401);
    const ada = await signUpUser(api, "ada");
    expect((await api.call("PATCH", "/v1/me/privacy", { cookie: ada.token, origin: "https://evil.example", json: { showMemberSince: false } })).status).toBe(403);
  });

  it("both default to shown; a patch changes only the switches given", async () => {
    const ada = await signUpUser(api, "ada");
    expect(PrivacyResponse.parse(await json(await api.call("GET", "/v1/me/privacy", { cookie: ada.token })))).toEqual({ showMemberSince: true, showPaymentsReceived: true });
    const res = await api.call("PATCH", "/v1/me/privacy", { cookie: ada.token, json: { showPaymentsReceived: false } });
    expect(await json(res)).toEqual({ showMemberSince: true, showPaymentsReceived: false });
    expect(await json(await api.call("GET", "/v1/me/privacy", { cookie: ada.token }))).toEqual({ showMemberSince: true, showPaymentsReceived: false });
  });

  it("routes reject a body with userId, an empty body and unknown fields", async () => {
    const ada = await signUpUser(api, "ada");
    const bob = await signUpUser(api, "bob");
    for (const body of [{ showMemberSince: false, userId: bob.userId }, {}, { showMemberSince: "no" }, { other: true }]) {
      expect((await api.call("PATCH", "/v1/me/privacy", { cookie: ada.token, json: body })).status).toBe(400);
    }
    expect(await json(await api.call("GET", "/v1/me/privacy", { cookie: bob.token }))).toEqual({ showMemberSince: true, showPaymentsReceived: true });
  });
});
