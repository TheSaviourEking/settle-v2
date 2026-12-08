import { newId, parseUsd, usd, type Usd } from "@settle/contracts";
import { depositEntry, holder, userAvailable } from "@settle/domain";
import { createFakeWallet, FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { WalletProvider } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { detailOf } from "../payouts/refusal.js";
import { networkBuffer, quoteSend, type SendDeps } from "./quote.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const CY = "0192f0a0-0000-7000-8000-000000000003";
const NOW = new Date("2026-11-19T10:00:00Z");
const ADA_ADDR = "0x1200000000000000000000000000000000aaab34";
const BOB_ADDR = "0xb0b0000000000000000000000000000000000b0b";
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };

let clock: FixedClock;
/** Every estimate asked for, and what the next one answers. */
let estimates: Array<{ providerAccountId: string; to: string; amount: Usd }>;
let nextEstimate: Awaited<ReturnType<WalletProvider["estimateFee"]>>;

async function config(kind: string, version: number, value: unknown, from = "1970-01-01") {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, ${from}, 'seed', 'test')`;
}

async function credit(userId: string, amount: Usd) {
  await t.uow.run(async (r) => {
    await r.ledger.ensureAccount(holder("fake", "acct", "USDC"), "holder");
    await r.ledger.ensureAccount(userAvailable(userId), "user_available");
    await r.ledger.post(
      depositEntry({ userId, provider: "fake", providerAccountId: "acct", asset: "USDC", chain: "base", txHash: `0x${"a".repeat(64)}`, logIndex: 0, amount }),
    );
  });
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  estimates = [];
  nextEstimate = { kind: "ok", value: usd(50_000n) };
  await t.owner`insert into users (id, username, display_name, wallet_status) values
    (${ADA}, 'ada', 'Ada', 'ready'), (${BOB}, 'bob', 'Bob Okafor', 'ready'), (${CY}, 'cyd', 'Cyd', 'pending')`;
  await t.uow.run(async (r) => {
    await r.accounts.insertWallet({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", addresses: [{ chain: "base", address: ADA_ADDR }], now: NOW });
    await r.accounts.insertWallet({ userId: BOB, provider: "fake", providerAccountId: "acct-bob", addresses: [{ chain: "base", address: BOB_ADDR }], now: NOW });
  });
  await config("fee_schedule", 1, { cashoutFeeBps: 80 });
  await config("limit_tiers", 1, LIMITS);
  await config("risk_settings", 1, RISK);
  await config("feature_flags", 1, FLAGS);
});

const wallet = (): WalletProvider => ({
  ...createFakeWallet(),
  async estimateFee(i) {
    estimates.push({ providerAccountId: i.providerAccountId, to: i.to, amount: i.amount });
    return nextEstimate;
  },
});
const deps = (): SendDeps => ({ uow: t.uow, clock, wallet: wallet() });
const codeOf = (o: { kind: string; code?: string }) => (o.kind === "rejected" ? o.code : o.kind);
const quotes = async () => (await t.owner<{ n: number }[]>`select count(*)::int as n from transfer_quotes`)[0]?.n;

describe("networkBuffer", () => {
  it("the quote's buffer is max(estimate × 1.5, $0.10) rounded up to the cent", () => {
    const min = parseUsd("0.10");
    expect(networkBuffer(parseUsd("0.05"), 15000, min)).toBe(parseUsd("0.10"));
    expect(networkBuffer(parseUsd("0.18316"), 15000, min)).toBe(parseUsd("0.28"));
    // Exactly a cent is not rounded up again; a micro-unit over is.
    expect(networkBuffer(parseUsd("0.20"), 15000, min)).toBe(parseUsd("0.30"));
    expect(networkBuffer(usd(200_001n), 15000, min)).toBe(parseUsd("0.31"));
    expect(networkBuffer(usd(0n), 15000, min)).toBe(min);
  });
});

describe("quoteSend", () => {
  it("quotes amount + buffered network cost from the sender's account to the recipient's address and stores it", async () => {
    await credit(ADA, parseUsd("100"));
    const r = await quoteSend(deps(), ADA, { username: " @Bob ", amount: parseUsd("50"), note: "Lunch" });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    expect(r.value).toEqual({
      quoteId: expect.any(String),
      amount: parseUsd("50"),
      networkCost: parseUsd("0.10"),
      total: parseUsd("50.10"),
      recipient: { username: "bob", displayName: "Bob Okafor" },
      expiresAt: new Date(NOW.getTime() + 60_000),
    });
    expect(estimates).toEqual([{ providerAccountId: "acct-ada", to: BOB_ADDR, amount: parseUsd("50") }]);
    const [q] = await t.owner<Record<string, unknown>[]>`select * from transfer_quotes where id = ${r.value.quoteId}`;
    expect(q).toMatchObject({
      user_id: ADA,
      kind: "send",
      recipient_user_id: BOB,
      withdraw_address_id: null,
      to_address: BOB_ADDR,
      amount_usd: "50000000",
      buffer_usd: "100000",
      estimate_usd: "50000",
      link_id: null,
      note: "Lunch",
      risk_version: 1,
      limits_version: 1,
      flags_version: 1,
      used_at: null,
    });
  });

  it("pins the config versions in effect", async () => {
    await credit(ADA, parseUsd("100"));
    await config("risk_settings", 2, { ...RISK, sendFeeBufferBps: 20000 }, "2026-11-01");
    await config("feature_flags", 2, FLAGS, "2026-11-01");
    nextEstimate = { kind: "ok", value: parseUsd("0.18316") };
    const r = await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("10") });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    expect(r.value.networkCost).toBe(parseUsd("0.37"));
    const [q] = await t.owner<{ risk_version: number; flags_version: number }[]>`select risk_version, flags_version from transfer_quotes`;
    expect(q).toEqual({ risk_version: 2, flags_version: 2 });
  });

  it("sending to yourself is CANNOT_SEND_TO_SELF", async () => {
    await credit(ADA, parseUsd("100"));
    expect(codeOf(await quoteSend(deps(), ADA, { username: "ADA", amount: parseUsd("5") }))).toBe("CANNOT_SEND_TO_SELF");
    expect(await quotes()).toBe(0);
  });

  it("a recipient without a ready wallet is RECIPIENT_NOT_READY", async () => {
    await credit(ADA, parseUsd("100"));
    expect(codeOf(await quoteSend(deps(), ADA, { username: "cyd", amount: parseUsd("5") }))).toBe("RECIPIENT_NOT_READY");
    // Ready, but no Base address on file.
    await t.owner`update users set wallet_status = 'ready' where id = ${CY}`;
    expect(codeOf(await quoteSend(deps(), ADA, { username: "cyd", amount: parseUsd("5") }))).toBe("RECIPIENT_NOT_READY");
    expect(codeOf(await quoteSend(deps(), ADA, { username: "nobody", amount: parseUsd("5") }))).toBe("RECIPIENT_NOT_FOUND");
    expect(codeOf(await quoteSend(deps(), ADA, { username: "not a name!", amount: parseUsd("5") }))).toBe("RECIPIENT_NOT_FOUND");
    expect(estimates).toEqual([]);
    expect(await quotes()).toBe(0);
  });

  it("a fee estimate failure stores no quote", async () => {
    await credit(ADA, parseUsd("100"));
    nextEstimate = { kind: "unknown", evidence: "timeout" };
    expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("5") }))).toBe("FEE_UNAVAILABLE");
    nextEstimate = { kind: "rejected", code: "FEE_UNAVAILABLE", message: "no" };
    expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("5") }))).toBe("FEE_UNAVAILABLE");
    expect(await quotes()).toBe(0);
  });

  it("sendsPaused refuses a quote before anything else", async () => {
    await credit(ADA, parseUsd("100"));
    await config("feature_flags", 2, { ...FLAGS, sendsPaused: true }, "2026-11-01");
    expect(codeOf(await quoteSend(deps(), ADA, { username: "nobody", amount: parseUsd("5") }))).toBe("SENDS_PAUSED");
    expect(estimates).toEqual([]);
    expect(await quotes()).toBe(0);
  });

  it("refuses fractions of a cent, below minSendUsd, over the per-transaction limit, and a balance that cannot cover amount + buffer", async () => {
    await credit(ADA, parseUsd("50.05"));
    expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: usd(5_000_001n) }))).toBe("VALIDATION");
    const small = await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("0.99") });
    expect(codeOf(small)).toBe("AMOUNT_TOO_SMALL");
    expect(detailOf(small)).toEqual({ minUsd: "1000000" });
    expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("200.01") }))).toBe("AMOUNT_TOO_LARGE");
    // $50 fits the balance, $50 + $0.10 does not.
    expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("50") }))).toBe("INSUFFICIENT_BALANCE");
    expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("49.95") }))).toBe("ok");
    expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("5"), note: "x".repeat(81) }))).toBe("VALIDATION");
  });

  it("the daily limit preview counts today's cash-outs and sends", async () => {
    await credit(ADA, parseUsd("500"));
    await t.owner`insert into transfer_quotes (id, user_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, estimate_usd, risk_version, limits_version, flags_version, expires_at, created_at)
      values (${newId()}, ${ADA}, 'send', ${BOB}, ${BOB_ADDR}, 150000000, 100000, 50000, 1, 1, 1, ${NOW}, ${NOW})`;
    const [q] = await t.owner<{ id: string }[]>`select id from transfer_quotes`;
    await t.owner`insert into transfers (id, user_id, serial, quote_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, state, created_at)
      values (${newId()}, ${ADA}, 'STL-AAAA-0001', ${q?.id ?? ""}, 'send', ${BOB}, ${BOB_ADDR}, 150000000, 100000, 'reserved', ${NOW})`;
    const r = await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("60") });
    expect(codeOf(r)).toBe("LIMIT_EXCEEDED");
    // The D20 verify hint rides along: Tier 2 would hold the day.
    expect(detailOf(r)).toEqual({ remainingUsd: "50000000", verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" });
    expect(r.kind === "rejected" && r.message).toContain("today's limit for money out");
  });

  it("money_out_locked_until and a sender wallet not ready refuse", async () => {
    await credit(ADA, parseUsd("100"));
    await t.owner`update users set money_out_locked_until = '2026-11-20T10:00:00Z' where id = ${ADA}`;
    expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("5") }))).toBe("MONEY_OUT_LOCKED");
    await t.owner`update users set money_out_locked_until = null, wallet_status = 'pending' where id = ${ADA}`;
    expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("5") }))).toBe("WALLET_NOT_READY");
  });

  describe("paying a request (linkId)", () => {
    async function link(over: { userId?: string; amount?: bigint | null; status?: string; expiresAt?: Date | null; requestedFrom?: string | null; dismissedAt?: Date | null } = {}) {
      const id = newId();
      await t.owner`insert into payment_links (id, user_id, slug, amount, note, expires_at, status, created_at, requested_from, dismissed_at)
        values (${id}, ${over.userId ?? BOB}, ${id.slice(-8)}, ${over.amount === undefined ? "20000000" : over.amount === null ? null : over.amount.toString()}, null,
          ${over.expiresAt === undefined ? new Date(NOW.getTime() + 86_400_000) : over.expiresAt}, ${over.status ?? "open"}, ${NOW}, ${over.requestedFrom ?? null}, ${over.dismissedAt ?? null})`;
      return id;
    }

    it("an open, unexpired link of the recipient for exactly this amount is carried on the quote", async () => {
      await credit(ADA, parseUsd("100"));
      const linkId = await link();
      const r = await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("20"), linkId });
      if (r.kind !== "ok") throw new Error(JSON.stringify(r));
      expect((await t.owner<{ link_id: string }[]>`select link_id from transfer_quotes`)[0]?.link_id).toBe(linkId);
    });

    it("anything else is REQUEST_NOT_FOUND and stores no quote", async () => {
      await credit(ADA, parseUsd("100"));
      const send = (linkId: string, amount = "20") => quoteSend(deps(), ADA, { username: "bob", amount: parseUsd(amount), linkId });
      expect(codeOf(await send(await link(), "21"))).toBe("REQUEST_NOT_FOUND");
      expect(codeOf(await send(await link({ userId: CY })))).toBe("REQUEST_NOT_FOUND");
      expect(codeOf(await send(await link({ status: "paid" })))).toBe("REQUEST_NOT_FOUND");
      expect(codeOf(await send(await link({ status: "closed" })))).toBe("REQUEST_NOT_FOUND");
      expect(codeOf(await send(await link({ expiresAt: NOW })))).toBe("REQUEST_NOT_FOUND");
      expect(codeOf(await send(await link({ amount: null })))).toBe("REQUEST_NOT_FOUND");
      expect(codeOf(await send(newId()))).toBe("REQUEST_NOT_FOUND");
      expect(codeOf(await send("not-an-id"))).toBe("REQUEST_NOT_FOUND");
      expect(await quotes()).toBe(0);
    });

    it("only the requested user can pay a request through Send", async () => {
      await credit(ADA, parseUsd("100"));
      const forCy = await link({ requestedFrom: CY });
      const forAda = await link({ requestedFrom: ADA });
      const send = (linkId: string) => quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("20"), linkId });
      expect(codeOf(await send(forCy))).toBe("REQUEST_NOT_FOUND");
      expect(await quotes()).toBe(0);
      expect(codeOf(await send(forAda))).toBe("ok");
      // Dismissing only hides it from "For you": it is still payable.
      const dismissed = await link({ requestedFrom: ADA, dismissedAt: NOW });
      expect(codeOf(await send(dismissed))).toBe("ok");
    });

    it("an open link without requested_from can be paid through Send", async () => {
      await credit(ADA, parseUsd("100"));
      const r = await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("20"), linkId: await link({ requestedFrom: null }) });
      expect(codeOf(r)).toBe("ok");
    });

    it("a bad link costs no provider call", async () => {
      await credit(ADA, parseUsd("100"));
      expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("21"), linkId: await link() }))).toBe("REQUEST_NOT_FOUND");
      expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("20"), linkId: await link({ requestedFrom: CY }) }))).toBe("REQUEST_NOT_FOUND");
      expect(estimates).toEqual([]);
    });
  });
});
