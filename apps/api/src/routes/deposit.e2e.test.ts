import { handleDepositHint, parseDepositHint } from "@settle/application";
import { IntentStatusResponse, ReceiptResponse } from "@settle/contracts";
import type { Logger } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { freshIp, giveWallet, HOOK_SECRET, json, signUpUser, useApi } from "../testing/harness.js";
import { seedMoneyConfig } from "../testing/money.js";

const api = useApi();
// /me reads the feature flags; every table is truncated per test.
beforeEach(() => seedMoneyConfig(api));

const quietLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quietLog };

describe("a payment, end to end through HTTP", () => {
  it("intent -> emit -> confirm -> hook -> worker -> balance, activity, receipt", async () => {
    const ada = await signUpUser(api, "ada");
    const addr = await giveWallet(api, ada.userId);
    const s = api.composed.services;

    const made = await json(await api.call("POST", "/v1/public/ada/intents", { json: { payerName: "Chidi", amount: "10000000" }, ip: freshIp() }));
    const intentId = String(made["intentId"]);
    const status = async () => IntentStatusResponse.parse(await (await api.call("GET", `/v1/public/intents/${intentId}`)).json());
    expect(await status()).toEqual({ status: "waiting" });

    const emitted = (await json(await api.call("POST", "/v1/_test/chain/emit", { json: { to: addr, amount: "10000000" } }))) as { txHash: string };
    await api.call("POST", "/v1/_test/chain/confirm", { json: { txHash: emitted.txHash, n: 12 } });
    const hook = await api.call("POST", "/v1/hooks/chain", {
      json: { chain: "base", txHash: emitted.txHash },
      headers: { "x-settle-hook": HOOK_SECRET },
      origin: null,
    });
    expect(hook.status).toBe(200);

    // What the worker does with the queued hint.
    const [msg] = await api.t.owner<{ payload: unknown }[]>`select payload from outbox where topic = 'deposit.hint'`;
    const hint = parseDepositHint(msg?.payload);
    expect(hint).not.toBeNull();
    if (!hint || !s.fakes) return;
    const result = await handleDepositHint({ uow: s.uow, clock: s.clock, observer: s.fakes.chain, random: s.random, payable: s.payable, log: quietLog, reporter: { capture: () => {}, message: () => {} } }, hint);
    expect(result).toBe("credited");

    const me = await json(await api.call("GET", "/v1/me", { cookie: ada.token }));
    expect(me).toMatchObject({ balance: "10000000", display: "$10.00", walletStatus: "ready" });

    const activity = (await json(await api.call("GET", "/v1/activity", { cookie: ada.token }))) as { items: Array<Record<string, unknown>> };
    expect(activity.items).toHaveLength(1);
    const item = activity.items[0] ?? {};
    expect(item).toMatchObject({ amount: "10000000", display: "$10.00", payerName: "Chidi" });
    expect(Object.keys(item).sort()).toEqual(["amount", "createdAt", "display", "kind", "label", "payerName", "serial", "status"]);

    const received = await status();
    expect(received).toEqual({ status: "received", receiptSerial: item["serial"] });

    const receipt = await api.call("GET", `/v1/receipts/${String(item["serial"]).toLowerCase()}`);
    expect(receipt.status).toBe(200);
    const parsed = ReceiptResponse.parse(await receipt.json());
    expect(parsed).toMatchObject({ amount: "10000000", display: "$10.00", payerName: "Chidi", recipient: { username: "ada", displayName: "Ada Okonkwo" } });
    expect((await api.call("GET", "/v1/receipts/STL-0000-0000")).status).toBe(404);
    expect((await api.call("GET", "/v1/receipts/garbage")).status).toBe(404);
  });

  it("an unknown intent id is 404 and reveals nothing else", async () => {
    expect((await api.call("GET", "/v1/public/intents/0192f0a0-0000-7000-8000-000000000001")).status).toBe(404);
    expect((await api.call("GET", "/v1/public/intents/not-a-uuid")).status).toBe(404);
  });

  it("activity paging parameters: both or neither of after_at / after_serial; limit 1-100", async () => {
    const ada = await signUpUser(api, "ada");
    const get = (q: string) => api.call("GET", `/v1/activity${q}`, { cookie: ada.token });
    expect((await get("")).status).toBe(200);
    expect((await get("?limit=5")).status).toBe(200);
    expect((await get("?after_at=2026-11-16T10:00:00Z&after_serial=STL-4Q7K-2291&limit=100")).status).toBe(200);
    for (const q of ["?after_at=2026-11-16T10:00:00Z", "?after_serial=STL-4Q7K-2291", "?limit=0", "?limit=101", "?limit=x", "?after_at=nope&after_serial=STL-4Q7K-2291", "?after_at=2026-11-16T10:00:00Z&after_serial=bad"]) {
      const res = await get(q);
      expect(res.status, q).toBe(400);
      expect((await json(res))["error"]).toMatchObject({ code: "VALIDATION" });
    }
  });
});
