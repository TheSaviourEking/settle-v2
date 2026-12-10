import { CheckAddressResponse, TransferConfirmResponse, WithdrawAddressesResponse, WithdrawQuoteResponse } from "@settle/contracts";
import { createLogger } from "@settle/observability";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { giveWallet, json, signUpUser, useApi, type User } from "../testing/harness.js";
import { fund, seedMoneyConfig, stepUpCode } from "../testing/money.js";

const lines: string[] = [];
const api = useApi({}, { logger: createLogger({ service: "api", env: "ci", sink: (l: string) => void lines.push(l) }) });
const ADDR = `0x${"ab12".repeat(10)}`;
let ada: User;

beforeEach(async () => {
  lines.length = 0;
  await seedMoneyConfig(api);
  // The overlay lives in the fake store, which outlives a test.
  await api.composed.services.fakes?.flags.set({ withdrawalsEnabled: false, sendsPaused: false });
  ada = await signUpUser(api, "ada");
  await giveWallet(api, ada.userId);
  await fund(api, ada.userId, "1000");
});

/** Addresses a test blocked on the fake screening provider; unblocked after it. */
const blockedByTest: string[] = [];
// The overlay and the screening blocks live in the fake store, which outlives a test: cleared even when a test fails.
afterEach(async () => {
  const f = api.composed.services.fakes;
  await f?.flags.reset();
  for (const a of blockedByTest.splice(0)) await f?.screening.unblock(a);
});

const fakes = () => {
  const f = api.composed.services.fakes;
  if (!f) throw new Error("fakes not wired");
  return f;
};
const errorCode = async (res: Response) => ((await json(res))["error"] as { code: string }).code;
const on = async () => {
  await fakes().flags.set({ withdrawalsEnabled: true });
  await fakes().users.setTier("ada", 2);
};

async function saveAddress(): Promise<string> {
  const check = CheckAddressResponse.parse(await json(await api.call("POST", "/v1/withdraw-addresses/check", { cookie: ada.token, json: { address: ADDR, label: "Cold" } })));
  const code = await stepUpCode(api, ada, "add_withdraw_address", check.pendingId);
  const res = await api.call("POST", "/v1/withdraw-addresses", { cookie: ada.token, json: { pendingId: check.pendingId, code } });
  expect(res.status).toBe(201);
  await fakes().users.ripenWithdrawAddress("ada", ADDR);
  return check.pendingId;
}

describe("withdrawal routes", () => {
  it("every route needs a session", async () => {
    for (const [m, p] of [["GET", "/v1/withdraw-addresses"], ["POST", "/v1/withdraw-addresses/check"], ["POST", "/v1/withdraw-addresses"], ["DELETE", "/v1/withdraw-addresses/x"], ["POST", "/v1/withdrawals/quotes"], ["POST", "/v1/withdrawals"], ["GET", "/v1/withdrawals/x"]] as const) {
      expect((await api.call(m, p, m === "GET" ? {} : { json: {} })).status).toBe(401);
    }
  });

  it("routes reject a body with userId", async () => {
    await on();
    for (const [p, body] of [
      ["/v1/withdraw-addresses/check", { address: ADDR, userId: ada.userId }],
      ["/v1/withdraw-addresses", { pendingId: "x", code: "123456", userId: ada.userId }],
      ["/v1/withdrawals/quotes", { addressId: "x", amount: "10000000", userId: ada.userId }],
      ["/v1/withdrawals", { quoteId: "x", code: "123456", userId: ada.userId }],
    ] as const) {
      const res = await api.call("POST", p, { cookie: ada.token, json: body });
      expect([res.status, await errorCode(res)]).toEqual([400, "VALIDATION"]);
    }
  });

  it("withdrawals routes are 403 WITHDRAWALS_OFF when the flag is off", async () => {
    await fakes().users.setTier("ada", 2);
    const a = await api.call("POST", "/v1/withdraw-addresses/check", { cookie: ada.token, json: { address: ADDR } });
    expect([a.status, await errorCode(a)]).toEqual([403, "WITHDRAWALS_OFF"]);
    const q = await api.call("POST", "/v1/withdrawals/quotes", { cookie: ada.token, json: { addressId: "0192f0a0-0000-7000-8000-000000000009", amount: "10000000" } });
    expect([q.status, await errorCode(q)]).toEqual([403, "WITHDRAWALS_OFF"]);
    // The list answers the same, so Settings shows no crypto word while withdrawals are off.
    const l = await api.call("GET", "/v1/withdraw-addresses", { cookie: ada.token });
    expect([l.status, await errorCode(l)]).toEqual([403, "WITHDRAWALS_OFF"]);
  });

  it("is TIER_REQUIRED below Tier 2", async () => {
    await fakes().flags.set({ withdrawalsEnabled: true });
    const a = await api.call("POST", "/v1/withdraw-addresses/check", { cookie: ada.token, json: { address: ADDR } });
    expect([a.status, await errorCode(a)]).toEqual([403, "TIER_REQUIRED"]);
  });

  it("the address list is TIER_REQUIRED below Tier 2, with the verify hint Settings draws (Task 11 B7)", async () => {
    await fakes().flags.set({ withdrawalsEnabled: true });
    const l = await api.call("GET", "/v1/withdraw-addresses", { cookie: ada.token });
    const body = (await json(l))["error"] as { code: string; message: string; detail?: Record<string, string> };
    expect(l.status).toBe(403);
    expect(body.code).toBe("TIER_REQUIRED");
    expect(body.message).toBe("Sending to a crypto wallet needs Tier 2. Your balance is unchanged. Getting paid is never paused by a limit.");
    expect(body.detail).toMatchObject({ verifyTier: "2", verifyIds: "nin,bvn" });
    expect(body.detail?.["verifyDailyUsd"]).toMatch(/^\d+$/);
  });

  it("a confirm after the flag goes off is refused with WITHDRAWALS_OFF and reserves nothing", async () => {
    await on();
    const addressId = await saveAddress();
    const q = WithdrawQuoteResponse.parse(await json(await api.call("POST", "/v1/withdrawals/quotes", { cookie: ada.token, json: { addressId, amount: "20000000" } })));
    const code = await stepUpCode(api, ada, "withdraw", q.quoteId);
    await fakes().flags.set({ withdrawalsEnabled: false });
    const res = await api.call("POST", "/v1/withdrawals", { cookie: ada.token, json: { quoteId: q.quoteId, code } });
    expect([res.status, await errorCode(res)]).toEqual([403, "WITHDRAWALS_OFF"]);
    expect(await api.t.owner`select 1 from transfers`).toHaveLength(0);
  });

  it("add, list, quote, confirm: the full address is shown only to its owner in the address list", async () => {
    await on();
    const addressId = await saveAddress();
    const everything: string[] = [];
    const list = await api.call("GET", "/v1/withdraw-addresses", { cookie: ada.token });
    const listText = await list.text();
    const addresses = WithdrawAddressesResponse.parse(JSON.parse(listText)).addresses;
    expect(addresses).toEqual([expect.objectContaining({ id: addressId, label: "Cold", address: ADDR, coolingOff: false })]);
    // Another user sees none of it.
    const bob = await signUpUser(api, "bob");
    await fakes().users.setTier("bob", 2);
    expect(await json(await api.call("GET", "/v1/withdraw-addresses", { cookie: bob.token }))).toEqual({ addresses: [] });

    const qRes = await api.call("POST", "/v1/withdrawals/quotes", { cookie: ada.token, json: { addressId, amount: "20000000" } });
    const qText = await qRes.text();
    everything.push(qText);
    const q = WithdrawQuoteResponse.parse(JSON.parse(qText));
    expect(q.address).toEqual({ id: addressId, label: "Cold", address: "0xab…ab12" });
    const code = await stepUpCode(api, ada, "withdraw", q.quoteId);
    const cRes = await api.call("POST", "/v1/withdrawals", { cookie: ada.token, json: { quoteId: q.quoteId, code } });
    expect(cRes.status).toBe(201);
    const done = TransferConfirmResponse.parse(await cRes.json());
    everything.push(JSON.stringify(done));
    const read = await api.call("GET", `/v1/withdrawals/${done.serial}`, { cookie: ada.token });
    everything.push(await read.text());
    const activity = await (await api.call("GET", "/v1/activity", { cookie: ada.token })).text();
    everything.push(activity, await (await api.call("GET", "/v1/me", { cookie: ada.token })).text());
    expect(JSON.parse(activity).items[0]).toMatchObject({ kind: "withdrawal", label: "Sent to a saved address ···ab12", payerName: null, status: "on_its_way" });
    expect(JSON.parse(everything[2] ?? "{}")).toMatchObject({ kind: "withdraw", recipient: { address: "0xab…ab12", label: "Cold" } });
    for (const text of everything) expect(text).not.toContain(ADDR.slice(2));
    expect(lines.join("\n")).not.toContain(ADDR.slice(2, 30));
  });

  it("a failed withdrawal shows the attempted amount back in the balance", async () => {
    await on();
    const addressId = await saveAddress();
    const q = WithdrawQuoteResponse.parse(await json(await api.call("POST", "/v1/withdrawals/quotes", { cookie: ada.token, json: { addressId, amount: "20000000" } })));
    const code = await stepUpCode(api, ada, "withdraw", q.quoteId);
    const done = TransferConfirmResponse.parse(await json(await api.call("POST", "/v1/withdrawals", { cookie: ada.token, json: { quoteId: q.quoteId, code } })));
    await api.t.owner`update transfers set state = 'failed' where serial = ${done.serial}`;
    const items = (await json(await api.call("GET", "/v1/activity", { cookie: ada.token })))["items"] as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({ kind: "withdrawal", amount: "20000000", display: "$20.00", status: "back_in_balance" });
  });

  it("refuses a bad address, a Settle wallet and a blocked address; removing is the owner's only", async () => {
    await on();
    const bad = await api.call("POST", "/v1/withdraw-addresses/check", { cookie: ada.token, json: { address: "0x123" } });
    expect([bad.status, await errorCode(bad)]).toEqual([422, "ADDRESS_INVALID"]);
    const bob = await signUpUser(api, "bob");
    const bobAddr = await giveWallet(api, bob.userId);
    const settle = await api.call("POST", "/v1/withdraw-addresses/check", { cookie: ada.token, json: { address: bobAddr } });
    expect([settle.status, await errorCode(settle)]).toEqual([422, "ADDRESS_IS_SETTLE_USER"]);
    // The fake store outlives a test: block an address no other test uses, and unblock it after (afterEach).
    const listed = `0x${"cd34".repeat(10)}`;
    blockedByTest.push(listed);
    await fakes().screening.block(listed);
    const blocked = await api.call("POST", "/v1/withdraw-addresses/check", { cookie: ada.token, json: { address: listed } });
    expect([blocked.status, await errorCode(blocked)]).toEqual([422, "ADDRESS_BLOCKED"]);
  });

  it("DELETE removes the owner's address; someone else's is 404", async () => {
    await on();
    const addressId = await saveAddress();
    const bob = await signUpUser(api, "bob");
    expect((await api.call("DELETE", `/v1/withdraw-addresses/${addressId}`, { cookie: bob.token })).status).toBe(404);
    expect(await json(await api.call("DELETE", `/v1/withdraw-addresses/${addressId}`, { cookie: ada.token }))).toEqual({ removed: true });
    expect(await json(await api.call("GET", "/v1/withdraw-addresses", { cookie: ada.token }))).toEqual({ addresses: [] });
  });

  it("each confirm and read route takes only its own kind: a send is not a withdrawal and vice versa", async () => {
    await on();
    const addressId = await saveAddress();
    const bob = await signUpUser(api, "bob");
    await giveWallet(api, bob.userId);
    // A withdrawal quote confirmed through /sends: not found, nothing reserved, its code still good for /withdrawals.
    const wq = WithdrawQuoteResponse.parse(await json(await api.call("POST", "/v1/withdrawals/quotes", { cookie: ada.token, json: { addressId, amount: "20000000" } })));
    const wcode = await stepUpCode(api, ada, "withdraw", wq.quoteId);
    const wrong = await api.call("POST", "/v1/sends", { cookie: ada.token, json: { quoteId: wq.quoteId, code: wcode } });
    expect([wrong.status, await errorCode(wrong)]).toEqual([404, "NOT_FOUND"]);
    expect(await api.t.owner`select 1 from transfers`).toHaveLength(0);
    const w = TransferConfirmResponse.parse(await json(await api.call("POST", "/v1/withdrawals", { cookie: ada.token, json: { quoteId: wq.quoteId, code: wcode } })));
    expect((await api.call("GET", `/v1/sends/${w.serial}`, { cookie: ada.token })).status).toBe(404);
    expect((await api.call("GET", `/v1/sends/${w.transferId}`, { cookie: ada.token })).status).toBe(404);
    expect((await api.call("GET", `/v1/withdrawals/${w.serial}`, { cookie: ada.token })).status).toBe(200);
    // A send quote confirmed through /withdrawals: the same.
    const sq = await json(await api.call("POST", "/v1/sends/quotes", { cookie: ada.token, json: { username: "bob", amount: "5000000" } }));
    const squoteId = String(sq["quoteId"]);
    const scode = await stepUpCode(api, ada, "send", squoteId);
    const wrong2 = await api.call("POST", "/v1/withdrawals", { cookie: ada.token, json: { quoteId: squoteId, code: scode } });
    expect([wrong2.status, await errorCode(wrong2)]).toEqual([404, "NOT_FOUND"]);
    const s = TransferConfirmResponse.parse(await json(await api.call("POST", "/v1/sends", { cookie: ada.token, json: { quoteId: squoteId, code: scode } })));
    expect((await api.call("GET", `/v1/withdrawals/${s.serial}`, { cookie: ada.token })).status).toBe(404);
    expect((await api.call("GET", `/v1/sends/${s.serial}`, { cookie: ada.token })).status).toBe(200);
  });

  it("DELETE needs the web origin for a cookie session", async () => {
    const res = await api.call("DELETE", "/v1/withdraw-addresses/x", { cookie: ada.token, origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });
});
