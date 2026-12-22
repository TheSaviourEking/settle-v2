import { SendQuoteResponse, TransferConfirmResponse, TransferResponse } from "@settle/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { giveWallet, json, signUpUser, useApi, type User } from "../testing/harness.js";
import { fund, seedMoneyConfig, stepUpCode } from "../testing/money.js";

const api = useApi();
let ada: User;
let bob: User;
let bobAddress = "";

beforeEach(async () => {
  await seedMoneyConfig(api);
  await api.composed.services.fakes?.flags.set({ withdrawalsEnabled: false, sendsPaused: false });
  ada = await signUpUser(api, "ada");
  bob = await signUpUser(api, "bob");
  await giveWallet(api, ada.userId);
  bobAddress = await giveWallet(api, bob.userId);
  await api.t.owner`update users set display_name = 'Tunde Bakare' where id = ${bob.userId}`;
  await fund(api, ada.userId, "1000");
});

// The overlay lives in the fake store, which outlives a test: whatever a test set is cleared, even when it fails.
afterEach(async () => {
  await api.composed.services.fakes?.flags.reset();
});

const quote = (body: Record<string, unknown> = {}, who = ada) => api.call("POST", "/v1/sends/quotes", { cookie: who.token, json: { username: "bob", amount: "50000000", ...body } });
const errorCode = async (res: Response) => ((await json(res))["error"] as { code: string }).code;

async function send(amount = "50000000"): Promise<{ transferId: string; serial: string; quoteId: string }> {
  const q = await json(await quote({ amount }));
  const quoteId = String(q["quoteId"]);
  const code = await stepUpCode(api, ada, "send", quoteId);
  const res = await api.call("POST", "/v1/sends", { cookie: ada.token, json: { quoteId, code } });
  expect(res.status).toBe(201);
  const done = TransferConfirmResponse.parse(await res.json());
  return { transferId: done.transferId, serial: done.serial, quoteId };
}

describe("send routes", () => {
  it("POST /sends without a session is 401, and so is every other send route", async () => {
    expect((await api.call("POST", "/v1/sends", { json: { quoteId: "x", code: "123456" } })).status).toBe(401);
    expect((await api.call("POST", "/v1/sends/quotes", { json: { username: "bob", amount: "50000000" } })).status).toBe(401);
    expect((await api.call("GET", "/v1/sends/STL-AAAA-0000")).status).toBe(401);
  });

  it("writes need the web origin for a cookie session", async () => {
    const res = await api.call("POST", "/v1/sends/quotes", { cookie: ada.token, origin: "https://evil.example", json: { username: "bob", amount: "50000000" } });
    expect(res.status).toBe(403);
  });

  it("routes reject a body with userId", async () => {
    const posts: Array<[string, Record<string, unknown>]> = [
      ["/v1/sends/quotes", { username: "bob", amount: "50000000", userId: bob.userId }],
      ["/v1/sends/quotes", { username: "bob", amount: "50000000", recipientUserId: bob.userId }],
      ["/v1/sends", { quoteId: "x", code: "123456", userId: bob.userId }],
    ];
    for (const [path, body] of posts) {
      const res = await api.call("POST", path, { cookie: ada.token, json: body });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("VALIDATION");
    }
    expect(await api.t.owner`select 1 from transfer_quotes`).toHaveLength(0);
  });

  it("validates the body", async () => {
    for (const body of [{}, { username: "bob" }, { amount: "50000000" }, { username: "bob", amount: 50 }, { username: "bob", amount: "5.5" }, { username: "bob", amount: "50000000", linkId: "nope" }]) {
      expect((await api.call("POST", "/v1/sends/quotes", { cookie: ada.token, json: body })).status).toBe(400);
    }
    for (const body of [{}, { quoteId: "x" }, { code: "123456" }, { quoteId: 1, code: "123456" }]) {
      expect((await api.call("POST", "/v1/sends", { cookie: ada.token, json: body })).status).toBe(400);
    }
  });

  it("a quote shows the amount, the network cost and the total, with no id or address", async () => {
    const res = await quote({ note: "lunch" });
    expect(res.status).toBe(200);
    const text = await res.text();
    const q = SendQuoteResponse.parse(JSON.parse(text));
    expect(q.recipient).toEqual({ username: "bob", displayName: "Tunde Bakare" });
    expect(BigInt(q.total)).toBe(BigInt(q.amount) + BigInt(q.networkCost));
    expect(q.display.amount).toBe("$50.00");
    for (const secret of [bob.userId, ada.userId, bobAddress]) expect(text).not.toContain(secret);
  });

  it("quote refusals carry their status", async () => {
    const status = async (body: Record<string, unknown>) => {
      const res = await quote(body);
      return [res.status, await errorCode(res)];
    };
    expect(await status({ username: "nobody" })).toEqual([404, "RECIPIENT_NOT_FOUND"]);
    expect(await status({ username: "ada" })).toEqual([422, "CANNOT_SEND_TO_SELF"]);
    expect(await status({ amount: "300000000" })).toEqual([422, "AMOUNT_TOO_LARGE"]);
    expect(await status({ amount: "500000" })).toEqual([422, "AMOUNT_TOO_SMALL"]);
    expect(await status({ amount: "5000000", linkId: "0192f0a0-0000-7000-8000-000000000009" })).toEqual([404, "REQUEST_NOT_FOUND"]);
    await api.composed.services.fakes?.flags.set({ sendsPaused: true });
    try {
      expect(await status({})).toEqual([503, "SENDS_PAUSED"]);
    } finally {
      await api.composed.services.fakes?.flags.set({ sendsPaused: false });
    }
  });

  it("the over-the-limit refusal says the limit is for money out", async () => {
    await send("150000000");
    const res = await quote({ amount: "100000000" });
    expect(res.status).toBe(422);
    const err = (await json(res))["error"] as { code: string; message: string; detail: Record<string, string> };
    expect(err.code).toBe("LIMIT_EXCEEDED");
    expect(err.message).toContain("today's limit for money out");
    expect(err.message).not.toMatch(/cash-out limit/);
    // The D20 verify hint rides along: Tier 2 (on in the seeded flags) would hold the day.
    expect(err.detail).toEqual({ remainingUsd: "50000000", verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" });
    expect(err.message).toMatch(/Getting paid is never paused by a limit\.$/);
  });

  it("quotes and confirms are limited to 20 per 10 minutes per user", async () => {
    for (let i = 0; i < 20; i++) expect((await quote({ username: "nobody" })).status).toBe(404);
    expect((await quote({ username: "nobody" })).status).toBe(429);
    expect((await api.call("POST", "/v1/sends", { cookie: ada.token, json: { quoteId: "x", code: "123456" } })).status).toBe(429);
    expect((await quote({ username: "ada" }, bob)).status).toBe(422); // another user has their own bucket
  });

  it("confirm is 201 with the status, reserves the money, and reading it shows the person's view only", async () => {
    const { transferId, serial, quoteId } = await send();
    const [t] = await api.t.owner<{ user_id: string; recipient_user_id: string; state: string }[]>`select user_id, recipient_user_id, state from transfers where id = ${transferId}`;
    expect(t).toEqual({ user_id: ada.userId, recipient_user_id: bob.userId, state: "reserved" });
    const read = await api.call("GET", `/v1/sends/${serial.toLowerCase()}`, { cookie: ada.token });
    expect(read.status).toBe(200);
    const text = await read.text();
    const body = TransferResponse.parse(JSON.parse(text));
    expect(body).toMatchObject({ id: transferId, serial, kind: "send", status: "on_its_way", amount: "50000000", charged: null, recipient: { username: "bob", displayName: "Tunde Bakare" } });
    expect(BigInt(body.total)).toBe(BigInt(body.amount) + BigInt(body.networkCost));
    for (const secret of [bob.userId, bobAddress, "txHash", "providerRef", "reserved"]) expect(text).not.toContain(secret);
    expect(await json(await api.call("GET", `/v1/sends/${transferId}`, { cookie: ada.token }))).toEqual(JSON.parse(text));
    // Someone else's transfer does not exist for them.
    expect((await api.call("GET", `/v1/sends/${transferId}`, { cookie: bob.token })).status).toBe(404);
    // The same quote confirmed again is the same transfer.
    const code = await stepUpCode(api, ada, "send", quoteId);
    const again = await api.call("POST", "/v1/sends", { cookie: ada.token, json: { quoteId, code } });
    expect(await json(again)).toMatchObject({ transferId, serial });
  });

  it("a wrong code is 400 CODE_INVALID and nothing is reserved", async () => {
    const quoteId = String((await json(await quote()))["quoteId"]);
    const code = await stepUpCode(api, ada, "send", quoteId);
    const res = await api.call("POST", "/v1/sends", { cookie: ada.token, json: { quoteId, code: code === "000000" ? "000001" : "000000" } });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("CODE_INVALID");
    expect(await api.t.owner`select 1 from transfers`).toHaveLength(0);
  });
});

describe("transfers in activity", () => {
  it("activity shows a send as Sent to Tunde Bakare with the total", async () => {
    const { serial } = await send();
    const q = (await api.t.owner<{ buffer_usd: string }[]>`select buffer_usd from transfers`)[0];
    const total = 50_000_000n + BigInt(q?.buffer_usd ?? "0");
    const items = (await json(await api.call("GET", "/v1/activity", { cookie: ada.token })))["items"] as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "sent", serial, amount: total.toString(), label: "Sent to Tunde Bakare", payerName: null, status: "on_its_way" });
    expect(String(items[0]?.["display"]).startsWith("−$")).toBe(true);
  });

  it("a failed send shows the attempted amount, back in the balance, with no minus and no total", async () => {
    const { serial } = await send();
    await api.t.owner`update transfers set state = 'failed' where serial = ${serial}`;
    const items = (await json(await api.call("GET", "/v1/activity", { cookie: ada.token })))["items"] as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({ kind: "sent", amount: "50000000", display: "$50.00", status: "back_in_balance" });
    const read = await json(await api.call("GET", `/v1/sends/${serial}`, { cookie: ada.token }));
    expect(read).toMatchObject({ status: "back_in_balance", amount: "50000000", total: "0", charged: "0" });
  });

  it("the recipient's activity row says From @ada", async () => {
    const { transferId } = await send();
    const s = api.composed.services;
    const f = s.fakes;
    if (!f) throw new Error("fakes not wired");
    const e = await f.chain.emit({ to: bobAddress, amount: 50_000_000n as never });
    await f.chain.confirm(e.txHash, 12);
    const { handleDepositHint } = await import("@settle/application");
    const quiet = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };
    expect(
      await handleDepositHint({ uow: s.uow, clock: s.clock, observer: f.chain, random: s.random, payable: s.payable, log: quiet, reporter: { capture: () => {}, message: () => {} } }, { chain: "base", txHash: e.txHash, firstSeenAt: s.clock.now() }),
    ).toBe("credited");
    await api.t.owner`update deposits set transfer_id = ${transferId} where tx_hash = ${e.txHash}`;
    await api.t.owner`update receipts set transfer_id = ${transferId} where deposit_id = (select id from deposits where tx_hash = ${e.txHash})`;
    const items = (await json(await api.call("GET", "/v1/activity", { cookie: bob.token })))["items"] as Array<Record<string, unknown>>;
    expect(items).toEqual([expect.objectContaining({ kind: "received", label: "From @ada", payerName: "Ada Okonkwo", amount: "50000000", display: "$50.00", status: null })]);
  });
});
