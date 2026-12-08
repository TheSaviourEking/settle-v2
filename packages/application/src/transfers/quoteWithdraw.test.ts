import { newId, parseUsd, type Outcome } from "@settle/contracts";
import { depositEntry, holder, userAvailable } from "@settle/domain";
import { createFakeWallet, FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { WalletProvider } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { detailOf } from "../payouts/refusal.js";
import { quoteWithdraw } from "./quoteWithdraw.js";
import type { SendDeps } from "./quote.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
const DAY = 86_400_000;
const ADA_ADDR = "0x1200000000000000000000000000000000aaab34";
const BOB_ADDR = "0xb0b0000000000000000000000000000000000b0b";
const LEDGER = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };

let clock: FixedClock;
let estimates: Array<{ to: string }>;

async function config(kind: string, version: number, value: unknown, from = "1970-01-01") {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, ${from}, 'seed', 'test')`;
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  estimates = [];
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 2), (${BOB}, 'bob', 'Bob', 'ready', 2)`;
  await t.uow.run(async (r) => {
    await r.accounts.insertWallet({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", addresses: [{ chain: "base", address: ADA_ADDR }], now: NOW });
    await r.accounts.insertWallet({ userId: BOB, provider: "fake", providerAccountId: "acct-bob", addresses: [{ chain: "base", address: BOB_ADDR }], now: NOW });
    await r.ledger.ensureAccount(holder("fake", "acct-ada", "USDC"), "holder");
    await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
    await r.ledger.post(depositEntry({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", asset: "USDC", chain: "base", txHash: `0x${"a".repeat(64)}`, logIndex: 0, amount: parseUsd("100") }));
  });
  await config("fee_schedule", 1, { cashoutFeeBps: 80 });
  await config("limit_tiers", 1, LIMITS);
  await config("risk_settings", 1, RISK);
  await config("feature_flags", 1, FLAGS);
});

const wallet = (): WalletProvider => {
  const inner = createFakeWallet();
  return {
    ...inner,
    estimateFee: (i) => {
      estimates.push({ to: i.to });
      return inner.estimateFee(i);
    },
  };
};
const deps = (): SendDeps => ({ uow: t.uow, clock, wallet: wallet() });
const codeOf = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);

/** A saved, active address (as addWithdrawAddress leaves it) whose cooling-off ends at `usableFrom`. */
async function saved(userId = ADA, address = LEDGER, usableFrom = new Date(NOW.getTime() + DAY)): Promise<string> {
  const id = newId();
  await t.uow.run(async (r) => {
    await r.withdrawAddresses.insertPending({ id, userId, chain: "base", address, label: "My Ledger", screenedAt: NOW, createdAt: NOW });
    await r.withdrawAddresses.activate(userId, id, NOW, usableFrom);
  });
  return id;
}

describe("quoteWithdraw", () => {
  it("a new address cannot be used before its cooling-off ends", async () => {
    const addressId = await saved();
    const early = await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd("20") });
    expect(early).toMatchObject({ kind: "rejected", code: "ADDRESS_COOLING_OFF" });
    expect(detailOf(early)).toEqual({ usableFrom: new Date(NOW.getTime() + DAY).toISOString() });
    // The person reads Lagos time; the ISO instant stays in the detail for the client.
    expect(early.kind === "rejected" && early.message).toBe("A new address can receive money from 11:00 on 20 Nov 2026, Lagos time. Your balance is unchanged.");
    clock.advance(DAY - 1);
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd("20") }))).toBe("ADDRESS_COOLING_OFF");
    expect(await t.owner`select 1 from transfer_quotes`).toHaveLength(0);
    clock.advance(1);
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd("20") }))).toBe("ok");
  });

  it("quotes amount + network cost to the saved address and stores a withdraw quote", async () => {
    const addressId = await saved(ADA, LEDGER, NOW);
    const q = await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd("20") });
    if (q.kind !== "ok") throw new Error(JSON.stringify(q));
    expect(q.value).toMatchObject({ amount: parseUsd("20"), networkCost: parseUsd("0.10"), total: parseUsd("20.10"), address: { id: addressId, label: "My Ledger", address: "0x5a…eaed" } });
    expect(estimates).toEqual([{ to: LEDGER }]);
    const [row] = await t.owner<Record<string, unknown>[]>`select * from transfer_quotes where id = ${q.value.quoteId}`;
    expect(row).toMatchObject({ kind: "withdraw", recipient_user_id: null, withdraw_address_id: addressId, to_address: LEDGER, amount_usd: "20000000", buffer_usd: "100000" });
  });

  it("needs Tier 2, withdrawals on and sends not paused", async () => {
    const addressId = await saved(ADA, LEDGER, NOW);
    await t.owner`update users set tier = 1 where id = ${ADA}`;
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd("20") }))).toBe("TIER_REQUIRED");
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await config("feature_flags", 2, { ...FLAGS, withdrawalsEnabled: false }, NOW.toISOString());
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd("20") }))).toBe("WITHDRAWALS_OFF");
    await config("feature_flags", 3, { ...FLAGS, sendsPaused: true }, NOW.toISOString());
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd("20") }))).toBe("SENDS_PAUSED");
    expect(estimates).toEqual([]);
  });

  it("a removed address is ADDRESS_INVALID; another user's or an unknown one is NOT_FOUND", async () => {
    const addressId = await saved(ADA, LEDGER, NOW);
    const bobs = await saved(BOB, LEDGER, NOW);
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId: bobs, amount: parseUsd("20") }))).toBe("NOT_FOUND");
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId: newId(), amount: parseUsd("20") }))).toBe("NOT_FOUND");
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId: "nonsense", amount: parseUsd("20") }))).toBe("NOT_FOUND");
    await t.uow.run((r) => r.withdrawAddresses.remove(ADA, addressId, NOW));
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd("20") }))).toBe("ADDRESS_INVALID");
  });

  it("limits are shared with sends and cash-outs, and the balance must cover the network cost", async () => {
    const addressId = await saved(ADA, LEDGER, NOW);
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd("100") }))).toBe("INSUFFICIENT_BALANCE");
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd("0.50") }))).toBe("AMOUNT_TOO_SMALL");
    expect(codeOf(await quoteWithdraw(deps(), ADA, { addressId, amount: 20_000_001n as never }))).toBe("VALIDATION");
  });
});
