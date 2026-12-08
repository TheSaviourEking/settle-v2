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

describe("GET /v1/me money-out state", () => {
  it("me reports paused sends and payouts", async () => {
    const ada = await signUpUser(api, "ada");
    const me = async () => MeResponse.parse(await json(await api.call("GET", "/v1/me", { cookie: ada.token })));
    expect(await me()).toMatchObject({ frozen: false, locked: false, moneyOutLockedUntil: null, paused: { sends: false, payouts: false } });
    await api.composed.services.fakes?.flags.set({ sendsPaused: true });
    expect((await me()).paused).toEqual({ sends: true, payouts: false });
    await api.composed.services.fakes?.flags.set({ sendsPaused: false, payoutsPaused: true });
    expect((await me()).paused).toEqual({ sends: false, payouts: true });
  });

  it("me reports locked with no unlock time for a lock with no valid end", async () => {
    const ada = await signUpUser(api, "ada");
    const me = async () => MeResponse.parse(await json(await api.call("GET", "/v1/me", { cookie: ada.token })));
    const until = new Date(Date.now() + 3_600_000);
    await api.t.owner`update users set money_out_locked_until = ${until} where id = ${ada.userId}`;
    expect(await me()).toMatchObject({ frozen: false, locked: true, moneyOutLockedUntil: until.toISOString() });
    // 'infinity' is a valid timestamptz that no JavaScript Date can hold: the gates refuse naming no time.
    await api.t.owner`update users set money_out_locked_until = 'infinity' where id = ${ada.userId}`;
    expect(await me()).toMatchObject({ frozen: false, locked: true, moneyOutLockedUntil: null });
    // A freeze wins over a lock.
    expect((await api.call("POST", "/v1/_test/users/frozen", { json: { username: "ada" } })).status).toBe(204);
    expect(await me()).toMatchObject({ frozen: true, locked: false, moneyOutLockedUntil: null });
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
