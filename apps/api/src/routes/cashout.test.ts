import { parseUsd } from "@settle/contracts";
import { depositEntry, holder, userAvailable } from "@settle/domain";
import { beforeEach, describe, expect, it } from "vitest";
import { giveWallet, json, signUpUser, useApi, type User } from "../testing/harness.js";

const api = useApi();

async function seed(): Promise<User> {
  const u = await signUpUser(api, "ada");
  await giveWallet(api, u.userId);
  const rows = [
    ["fee_schedule", { cashoutFeeBps: 80 }],
    ["limit_tiers", { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } }],
    ["risk_settings", { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }],
    ["feature_flags", { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }],
  ] as const;
  for (const [kind, value] of rows) {
    await api.t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values (${kind}, 1, ${api.t.owner.json(value)}, '1970-01-01', 'seed', 'x') on conflict do nothing`;
  }
  await api.composed.services.uow.run(async (r) => {
    await r.ledger.ensureAccount(userAvailable(u.userId), "user_available");
    await r.ledger.ensureAccount(holder("fake", "acct", "USDC"), "holder");
    await r.ledger.post(depositEntry({ userId: u.userId, provider: "fake", providerAccountId: "acct", asset: "USDC", chain: "base", txHash: `0x${"a".repeat(64)}`, logIndex: 0, amount: parseUsd("1000") }));
  });
  return u;
}
let ada: User;
beforeEach(async () => {
  ada = await seed();
});
const bankId = async () => (await api.t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${ada.userId}`)[0]?.id ?? "";

describe("cash-out routes", () => {
  it("every route needs a session", async () => {
    expect((await api.call("GET", "/v1/cashout/options")).status).toBe(401);
    expect((await api.call("POST", "/v1/cashout/quotes", { json: { amountUsd: "50000000", bankAccountId: "x" } })).status).toBe(401);
  });

  it("options: the user's accounts without numbers, limits and fee", async () => {
    const res = await api.call("GET", "/v1/cashout/options", { cookie: ada.token });
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    // Ids are random UUIDs whose digits can run to ten by chance: mask them before looking for a number.
    expect(text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")).not.toMatch(/\d{10}/);
    expect(text).not.toContain("0123456789");
    const o = JSON.parse(text);
    expect(o).toMatchObject({ tier: 1, dailyUsd: "200000000", remainingUsd: "200000000", minUsd: "1000000", feeBps: 80, paused: false, moneyOutLockedUntil: null, frozen: false, locked: false });
    expect(o.bankAccounts).toHaveLength(1);
    expect(o.bankAccounts[0]).toMatchObject({ bankName: "GTBank", last4: "6789" });
  });

  it("quote for $50: exact figures, and a body userId is ignored", async () => {
    const bob = await signUpUser(api, "bob");
    const res = await api.call("POST", "/v1/cashout/quotes", { cookie: ada.token, json: { amountUsd: "50000000", bankAccountId: await bankId(), userId: bob.userId } });
    expect(res.status).toBe(200);
    const q = await json(res);
    expect(q).toMatchObject({ amountUsd: "50000000", feeBps: 80, effectiveRate: "1416.74", ngnGross: "7083700", feeNgn: "56670", ngnNet: "7027030", bank: { name: "GTBank", last4: "6789" } });
    expect(q["display"]).toMatchObject({ ngnGross: "₦70,837.00", feeNgn: "₦566.70", ngnNet: "₦70,270.30" });
    const rows = await api.t.owner<{ user_id: string }[]>`select user_id from payout_quotes where id = ${String(q["id"])}`;
    expect(rows).toEqual([{ user_id: ada.userId }]);
  });

  it("another user's bank account is 404 BANK_ACCOUNT_NOT_FOUND", async () => {
    const bob = await signUpUser(api, "bob");
    await giveWallet(api, bob.userId);
    const res = await api.call("POST", "/v1/cashout/quotes", { cookie: bob.token, json: { amountUsd: "50000000", bankAccountId: await bankId() } });
    expect(res.status).toBe(404);
    expect((await json(res))["error"]).toMatchObject({ code: "BANK_ACCOUNT_NOT_FOUND" });
  });

  it("limit refusals carry their status and detail", async () => {
    const id = await bankId();
    const big = await api.call("POST", "/v1/cashout/quotes", { cookie: ada.token, json: { amountUsd: "300000000", bankAccountId: id } });
    expect(big.status).toBe(422);
    expect((await json(big))["error"]).toMatchObject({ code: "AMOUNT_TOO_LARGE" });
    const small = await api.call("POST", "/v1/cashout/quotes", { cookie: ada.token, json: { amountUsd: "500000", bankAccountId: id } });
    expect((await json(small))["error"]).toMatchObject({ code: "AMOUNT_TOO_SMALL" });
    await api.t.owner`update users set money_out_locked_until = '2999-01-01T00:00:00Z' where id = ${ada.userId}`;
    const locked = await api.call("POST", "/v1/cashout/quotes", { cookie: ada.token, json: { amountUsd: "50000000", bankAccountId: id } });
    expect(locked.status).toBe(423);
    expect((await json(locked))["error"]).toMatchObject({ code: "MONEY_OUT_LOCKED", detail: { unlockAt: "2999-01-01T00:00:00.000Z" } });
  });

  it("paused is 503 PAYOUTS_PAUSED and bad bodies are 400", async () => {
    const id = await bankId();
    await api.t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values ('feature_flags', 2, '{"payoutsPaused": true, "offrampFromAccount": false, "sendsPaused": false, "withdrawalsEnabled": false, "tier2Enabled": true, "tier3Enabled": false, "recoveryEnabled": true, "tier2RequiresBvn": true}', '2026-01-01', 'ada', 'pause')`;
    const res = await api.call("POST", "/v1/cashout/quotes", { cookie: ada.token, json: { amountUsd: "50000000", bankAccountId: id } });
    expect(res.status).toBe(503);
    expect((await json(res))["error"]).toMatchObject({ code: "PAYOUTS_PAUSED" });
    for (const body of [{}, { amountUsd: "50.5", bankAccountId: id }, { amountUsd: 50, bankAccountId: id }]) {
      expect((await api.call("POST", "/v1/cashout/quotes", { cookie: ada.token, json: body })).status).toBe(400);
    }
  });

  it("quotes are limited to 20 per 10 minutes per user", async () => {
    const id = await bankId();
    const body = { amountUsd: "5000000", bankAccountId: id };
    for (let i = 0; i < 20; i++) expect((await api.call("POST", "/v1/cashout/quotes", { cookie: ada.token, json: body })).status).toBe(200);
    expect((await api.call("POST", "/v1/cashout/quotes", { cookie: ada.token, json: body })).status).toBe(429);
    const bob = await signUpUser(api, "bob");
    await giveWallet(api, bob.userId);
    expect((await api.call("POST", "/v1/cashout/quotes", { cookie: bob.token, json: body })).status).toBe(404); // not limited, just not his account
  });

  describe("confirm and read", () => {
    async function quoteAndCode(user = ada): Promise<{ quoteId: string; code: string }> {
      const q = await json(await api.call("POST", "/v1/cashout/quotes", { cookie: user.token, json: { amountUsd: "50000000", bankAccountId: await bankId() } }));
      const quoteId = String(q["id"]);
      const sent = await api.call("POST", "/v1/step-up/code", { cookie: user.token, json: { purpose: "cash_out", subjectId: quoteId } });
      expect(sent.status).toBe(200);
      const code = await api.composed.services.fakes?.notifier.lastCode(user.email);
      if (!code) throw new Error("no step-up code");
      return { quoteId, code };
    }

    it("confirm needs a session and a valid body", async () => {
      expect((await api.call("POST", "/v1/cashouts", { json: { quoteId: "x", code: "123456" } })).status).toBe(401);
      expect((await api.call("GET", "/v1/cashouts/STL-AAAA-0000")).status).toBe(401);
      for (const body of [{}, { quoteId: "x" }, { code: "123456" }, { quoteId: 1, code: "123456" }]) {
        expect((await api.call("POST", "/v1/cashouts", { cookie: ada.token, json: body })).status).toBe(400);
      }
    });

    it("confirm is 201 with the payout; a body userId is ignored; reading it never shows provider details", async () => {
      const bob = await signUpUser(api, "bob");
      const { quoteId, code } = await quoteAndCode();
      const res = await api.call("POST", "/v1/cashouts", { cookie: ada.token, json: { quoteId, code, userId: bob.userId } });
      expect(res.status).toBe(201);
      const p = await json(res);
      expect(Object.keys(p).sort()).toEqual(["payoutId", "serial", "state"]);
      expect(p["state"]).toBe("reserved");
      const rows = await api.t.owner<{ user_id: string }[]>`select user_id from payouts where id = ${String(p["payoutId"])}`;
      expect(rows).toEqual([{ user_id: ada.userId }]);

      await api.t.owner`update payouts set deposit_address = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', provider_status = 'processing' where id = ${String(p["payoutId"])}`;
      const read = await api.call("GET", `/v1/cashouts/${String(p["payoutId"])}`, { cookie: ada.token });
      expect(read.status).toBe(200);
      const body = await json(read);
      expect(body).toMatchObject({
        id: p["payoutId"],
        serial: p["serial"],
        state: "on_its_way",
        amountUsd: "50000000",
        feeUsd: "400000",
        effectiveRate: "1416.74",
        ngnNet: "7027030",
        ngnOut: null,
        bank: "GTBank ···6789",
        completedAt: null,
        display: { amountUsd: "$50.00", feeUsd: "$0.40", ngnNet: "₦70,270.30", ngnOut: null },
      });
      const text = JSON.stringify(body);
      expect(text).not.toContain("0xdeadbeef");
      expect(text).not.toContain("processing");
      expect(text).not.toContain("0123456789");
      const bySerial = await api.call("GET", `/v1/cashouts/${String(p["serial"]).toLowerCase()}`, { cookie: ada.token });
      expect(await json(bySerial)).toEqual(body);
      // Someone else's payout does not exist for them.
      expect((await api.call("GET", `/v1/cashouts/${String(p["payoutId"])}`, { cookie: bob.token })).status).toBe(404);
      // The same quote confirmed again is the same payout.
      const again = await api.call("POST", "/v1/cashouts", { cookie: ada.token, json: { quoteId, code } });
      expect(await json(again)).toEqual(p);
    });

    it("a wrong code is 400 CODE_INVALID and nothing is reserved", async () => {
      const { quoteId, code } = await quoteAndCode();
      const res = await api.call("POST", "/v1/cashouts", { cookie: ada.token, json: { quoteId, code: code === "000000" ? "000001" : "000000" } });
      expect(res.status).toBe(400);
      expect((await json(res))["error"]).toMatchObject({ code: "CODE_INVALID" });
      expect(await api.t.owner`select 1 from payouts`).toHaveLength(0);
    });

    it("the activity list shows the cash-out as a minus with the bank", async () => {
      const { quoteId, code } = await quoteAndCode();
      const p = await json(await api.call("POST", "/v1/cashouts", { cookie: ada.token, json: { quoteId, code } }));
      const activity = (await json(await api.call("GET", "/v1/activity", { cookie: ada.token }))) as { items: Array<Record<string, unknown>> };
      expect(activity.items).toEqual([
        expect.objectContaining({ kind: "cash_out", serial: p["serial"], amount: "50000000", display: "−$50.00", label: "Cash out to GTBank ···6789", payerName: null, status: "on_its_way" }),
      ]);
    });

    it("a cash-out coming back still shows its minus: the money is not back yet", async () => {
      const { quoteId, code } = await quoteAndCode();
      const p = await json(await api.call("POST", "/v1/cashouts", { cookie: ada.token, json: { quoteId, code } }));
      await api.t.owner`update payouts set state = 'returning' where serial = ${String(p["serial"])}`;
      const activity = (await json(await api.call("GET", "/v1/activity", { cookie: ada.token }))) as { items: Array<Record<string, unknown>> };
      expect(activity.items).toEqual([expect.objectContaining({ display: "−$50.00", status: "coming_back" })]);
    });

    it("a cash-out that failed is shown without a minus and as back in the balance", async () => {
      const { quoteId, code } = await quoteAndCode();
      const p = await json(await api.call("POST", "/v1/cashouts", { cookie: ada.token, json: { quoteId, code } }));
      await api.t.owner`update payouts set state = 'failed' where serial = ${String(p["serial"])}`;
      const activity = (await json(await api.call("GET", "/v1/activity", { cookie: ada.token }))) as { items: Array<Record<string, unknown>> };
      expect(activity.items).toEqual([expect.objectContaining({ kind: "cash_out", amount: "50000000", display: "$50.00", status: "back_in_balance" })]);
    });
  });
});

