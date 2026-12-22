import { newId, ngn, parseUsd, usd } from "@settle/contracts";
import { depositEntry, holder, payoutReserveEntry, userAvailable, userReserved } from "@settle/domain";
import { createFakeChain, createFakeOfframp, FixedClock, memoryStore, type FakeChain, type FakeOfframp } from "@settle/fakes";
import { pushKeys, pushOn, useTestDb } from "@settle/persistence/testing";
import type { ErrorReporter, Logger, PayoutRecord, RandomSource, Repos } from "@settle/ports";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { handleDepositHint } from "../deposits/recordDeposit.js";
import { payoutTx } from "./applyTransition.js";
import { linkRefund } from "./returns.js";
import { sendSlowNotices } from "./sweeps.js";
import { trackPayout } from "./track.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000b1";
const ADDRESS = "0x00000000000000000000000000000000000000b1";
const NOW = new Date("2026-11-19T10:00:00Z");
const AMOUNT = parseUsd("50.00");

const logs: Array<{ event: string } & Record<string, unknown>> = [];
const log: Logger = {
  info: (event, f) => void logs.push({ event, ...f }),
  warn: (event, f) => void logs.push({ event, ...f }),
  error: (event, f) => void logs.push({ event, ...f }),
  child: () => log,
};
const reporter: ErrorReporter = { capture: () => {}, message: () => {} };

let clock: FixedClock;
let chain: FakeChain;
let offramp: FakeOfframp;
let payoutId = "";

const random: RandomSource = {
  bytes: (n) => new Uint8Array(randomBytes(n)),
  digits: (n) => Array.from(randomBytes(n), (b) => String(b % 10)).join(""),
};
const deps = () => ({ uow: t.uow, clock, log, reporter, offramp, observer: chain });
const depositDeps = () => ({ uow: t.uow, clock, observer: chain, random, payable: [{ chain: "base" as const, asset: "USDC" as const }], log, reporter });

beforeEach(async () => {
  logs.length = 0;
  clock = new FixedClock(NOW);
  const store = memoryStore();
  chain = createFakeChain({ store });
  offramp = createFakeOfframp({ store, clock });
  payoutId = newId();
  await t.uow.run(async (r) => {
    await r.accounts.insertUser({ id: ADA, username: "ada", displayName: "Ada", now: NOW });
    await r.accounts.insertWallet({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", addresses: [{ chain: "base", address: ADDRESS }], now: NOW });
    await r.ledger.ensureAccount(holder("fake", "acct-ada", "USDC"), "holder");
    await r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: NOW });
    await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
    await r.ledger.post(depositEntry({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", asset: "USDC", chain: "base", txHash: `0x${"c".repeat(64)}`, logIndex: 0, amount: parseUsd("100") }));
  });
  const [bank] = await t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${ADA}`;
  const quoteId = newId();
  const v = { feeVersion: 1, riskVersion: 1, limitsVersion: 1 };
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values ('risk_settings', 1, ${t.owner.json({ driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 })}, '1970-01-01', 'seed', 'test')`;
  await t.uow.run(async (r) => {
    await r.payouts.insertQuote({
      id: quoteId, userId: ADA, bankAccountId: bank?.id ?? "", amountUsd: AMOUNT, feeBps: 80, feeUsd: usd(400_000n), providerRate: "1416.74", effectiveRate: "1416.74",
      ngnGrossKobo: ngn(7_027_030n), feeNgnKobo: ngn(0n), ngnNetKobo: ngn(7_027_030n), expiresAt: NOW, providerExpiresAt: NOW, createdAt: NOW, ...v,
    });
    await r.payouts.insert({
      id: payoutId, userId: ADA, serial: "STL-TRAK-0001", quoteId, bankAccountId: bank?.id ?? "", bankLabel: "GTBank ···6789", amountUsd: AMOUNT, feeUsd: usd(400_000n),
      feeBps: 80, ngnNetKobo: ngn(7_027_030n), effectiveRate: "1416.74", fundingMode: "deposit_address", createdAt: NOW, ...v,
    });
    await r.ledger.ensureAccount(userReserved(ADA), "user_reserved");
    await r.ledger.post(payoutReserveEntry({ payoutId, userId: ADA, amount: AMOUNT }));
    // Funded: the deposit is at the provider.
    await r.payouts.advance(payoutId, 0, { state: "funded", fundedAt: NOW }, { at: NOW, data: { t: "test" } });
  });
  await offramp.initiate({
    payoutId, amount: AMOUNT, asset: "base:usdc", feeBps: 80, feeRecipient: `0x${"fe".repeat(20)}`, refundAddress: ADDRESS,
    beneficiary: { bankCode: "058", accountNumber: "0123456789", accountName: "ADA" }, senderName: "ADA", narration: "STL-TRAK-0001", purpose: "own_account", funding: { mode: "deposit_address" },
  });
});

const read = async (): Promise<PayoutRecord> => {
  const p = await t.uow.run((r) => r.payouts.get(payoutId));
  if (!p) throw new Error("no payout");
  return p;
};
const available = () => t.uow.run((r) => r.ledger.balance(userAvailable(ADA)));
const kinds = async () => (await t.owner<{ kind: string }[]>`select kind from journal_entries where idempotency_key like ${`payout:${payoutId}:%`} order by kind`).map((r) => r.kind);
const topics = async () => (await t.owner<{ topic: string; key: string }[]>`select topic, key from outbox order by created_at, id`).map((r) => `${r.topic} ${r.key}`);

/** A confirmed USDC transfer to Ada's address, credited through the normal deposit path. */
async function deposit(amount: bigint): Promise<string> {
  const e = await chain.emit({ to: ADDRESS, amount: usd(amount) });
  await chain.confirm(e.txHash, 12);
  expect(await handleDepositHint(depositDeps(), { chain: "base", txHash: e.txHash, firstSeenAt: clock.now() })).toBe("credited");
  return e.txHash;
}

describe("trackPayout", () => {
  it("applies completed once: ngn_out, completed_at and the provider's fee", async () => {
    clock.advance(9_000);
    await offramp.setStatus(payoutId, "completed");
    expect(await trackPayout(deps(), payoutId)).toBe("applied");
    expect(await trackPayout(deps(), payoutId)).toBe("skipped");
    expect(await read()).toMatchObject({ state: "completed", providerStatus: "completed", ngnOutKobo: 7_027_030n, completedAt: clock.now() });
    expect(await kinds()).toEqual(["payout_complete", "payout_reserve"]);
    expect(await topics()).toEqual([`notify.cashout ${payoutId}:done`]);
  });

  it("the taking-longer notice queues a push with its email", async () => {
    await pushOn(t, ADA);
    clock.advance(121_000);
    expect(await sendSlowNotices(deps(), 10)).toBe(1);
    expect(await topics()).toEqual([`notify.cashout ${payoutId}:slow`, `notify.push cashout_slow:${payoutId}`]);
  });

  it("a refused status read (PAYOUT_NOT_FOUND) or an unknown status changes nothing", async () => {
    const forgetful = createFakeOfframp({ store: memoryStore(), clock });
    expect(await trackPayout({ ...deps(), offramp: forgetful }, payoutId)).toBe("unchanged");
    await offramp.setRawStatus(payoutId, "WHATEVER");
    expect(await trackPayout(deps(), payoutId)).toBe("unchanged");
    expect(await read()).toMatchObject({ state: "funded", stateVersion: 1 });
  });

  it("returning + completed goes to review", async () => {
    await offramp.setStatus(payoutId, "failed");
    await trackPayout(deps(), payoutId);
    expect((await read()).state).toBe("returning");
    await offramp.setStatus(payoutId, "completed");
    expect(await trackPayout(deps(), payoutId)).toBe("applied");
    expect((await read()).state).toBe("needs_review");
    expect(await kinds()).toEqual(["payout_reserve", "payout_sent"]);
  });

  it("a webhook status on a failed payout (money left after the release) flags review, with no money effect", async () => {
    // Released after a transfer that answered rejected; the provider then reports progress.
    await t.uow.run((r) => r.payouts.advance(payoutId, 1, { state: "failed", failureReason: "transfer_rejected:TRANSFER_REFUSED" }, { at: NOW, data: { t: "test" } }));
    await offramp.setStatus(payoutId, "processing");
    expect(await trackPayout(deps(), payoutId)).toBe("applied");
    expect((await read()).state).toBe("needs_review"); // the fake reports processing, then completed
    expect(await kinds()).toEqual(["payout_reserve"]);
    expect(logs.filter((l) => l.event === "payout.needs_review")).toEqual([{ event: "payout.needs_review", payoutId }]);
    expect(await topics()).toEqual([]);
  });

  it("refund first: the earlier deposit is linked and the payout returned in the transition's own transaction", async () => {
    clock.advance(1_000);
    const tx = await deposit(AMOUNT); // credited as an ordinary payment: nothing is returning yet
    expect(await available()).toBe(parseUsd("100"));
    await offramp.setStatus(payoutId, "failed");
    expect(await trackPayout(deps(), payoutId)).toBe("applied");
    expect((await read()).state).toBe("returned");
    expect(await kinds()).toEqual(["payout_reserve", "payout_sent"]);
    expect(await available()).toBe(parseUsd("100")); // exactly once: reserve sent, refund already in available
    expect(await t.owner`select payout_id from deposits where tx_hash = ${tx}`).toEqual([{ payout_id: payoutId }]);
    expect((await topics()).filter((x) => x.startsWith("notify.cashout"))).toEqual([`notify.cashout ${payoutId}:returned:refund`]);
  });

  it("refund first ignores a deposit from before the money left, and one smaller than the payout", async () => {
    await deposit(AMOUNT); // at NOW: not after funded_at
    clock.advance(1_000);
    await deposit(parseUsd("10"));
    await offramp.setStatus(payoutId, "failed");
    await trackPayout(deps(), payoutId);
    expect((await read()).state).toBe("returning");
  });
});

describe("refund link (D7)", () => {
  async function returning(): Promise<void> {
    await offramp.setStatus(payoutId, "failed");
    await trackPayout(deps(), payoutId);
    expect((await read()).state).toBe("returning");
    clock.advance(1_000);
  }

  it("recordDeposit: a refund is credited, linked and returns the payout, with no receipt or payment email", async () => {
    await returning();
    const tx = await deposit(AMOUNT);
    expect((await read()).state).toBe("returned");
    expect(await available()).toBe(parseUsd("100"));
    expect(await t.owner`select payout_id from deposits where tx_hash = ${tx}`).toEqual([{ payout_id: payoutId }]);
    expect(await t.owner`select 1 from receipts`).toHaveLength(0);
    expect((await topics()).filter((x) => !x.startsWith("notify.cashout"))).toEqual([]);
  });

  it("a cash-out refund linked to its payout does not count toward the receive threshold", async () => {
    // Tier 1's money-in threshold is $40 here: the $50 refund alone is over it, and with a $20 payment more so.
    const limits = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "40.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('limit_tiers', 1, ${t.owner.json(limits)}, '1970-01-01', 'seed', 'test')`;
    await returning();
    await deposit(AMOUNT);
    expect((await read()).state).toBe("returned");
    expect(await t.owner`select 1 from compliance_cases`).toHaveLength(0);
    await deposit(parseUsd("20"));
    expect(await available()).toBe(parseUsd("120"));
    expect(await t.owner`select 1 from compliance_cases`).toHaveLength(0);
    // A third payment that crosses it on its own account opens the case.
    await deposit(parseUsd("21"));
    expect(await t.owner`select kind from compliance_cases`).toEqual([{ kind: "receive_over_threshold" }]);
  });

  it("recordDeposit: a payment smaller than the payout, while it is returning, stays an ordinary payment", async () => {
    await returning();
    const tx = await deposit(parseUsd("49"));
    // Credited with its receipt and "you got paid"; the payout keeps waiting (the 48 h flag covers a missing refund).
    expect((await read()).state).toBe("returning");
    expect(await available()).toBe(parseUsd("99"));
    expect(await t.owner`select payout_id from deposits where tx_hash = ${tx}`).toEqual([{ payout_id: null }]);
    expect(await t.owner`select 1 from receipts`).toHaveLength(1);
    expect((await topics()).filter((x) => x.startsWith("notify.payment_received"))).toHaveLength(1);
    expect(logs.filter((l) => l.event === "payout.needs_review")).toEqual([]);
  });

  it("linkRefund rolls the deposit's transaction back if the link does not take", async () => {
    await returning();
    const [row] = await t.owner<{ id: string }[]>`insert into deposits (id, chain, tx_hash, log_index, user_id, to_address, token_contract, raw_amount, status)
      values (${newId()}, 'base', ${`0x${"e".repeat(64)}`}, 0, ${ADA}, ${ADDRESS}, '0xtoken', 1, 'unsupported') returning id`;
    const linking = payoutTx({ uow: t.uow, log, reporter }, (r, alerts) => {
      const unlinkable: Repos = { ...r, deposits: { ...r.deposits, linkPayout: async () => false } };
      return linkRefund(unlinkable, alerts, { depositId: row?.id ?? "", userId: ADA, amount: AMOUNT, now: clock.now() });
    });
    await expect(linking).rejects.toThrow();
    expect((await read()).state).toBe("returning");
    expect(await t.owner`select payout_id from deposits where id = ${row?.id ?? ""}`).toEqual([{ payout_id: null }]);
  });

  it("linkRefund retries a lost race inside the deposit's transaction", async () => {
    await returning();
    const [row] = await t.owner<{ id: string }[]>`insert into deposits (id, chain, tx_hash, log_index, user_id, to_address, token_contract, raw_amount, status)
      values (${newId()}, 'base', ${`0x${"d".repeat(64)}`}, 0, ${ADA}, ${ADDRESS}, '0xtoken', 1, 'unsupported') returning id`;
    let lost = 0;
    const linked = await payoutTx({ uow: t.uow, log, reporter }, async (r, alerts) => {
      // The first advance loses (as if another writer moved the payout first); the retry re-reads and wins.
      const racing: Repos = { ...r, payouts: { ...r.payouts, advance: async (...a) => (lost++ === 0 ? false : r.payouts.advance(...a)) } };
      return linkRefund(racing, alerts, { depositId: row?.id ?? "", userId: ADA, amount: AMOUNT, now: clock.now() });
    });
    expect(linked).toBe(true);
    expect(lost).toBe(2);
    expect((await read()).state).toBe("returned");
  });

  it("linkRefund gives up (the deposit stays an ordinary payment) when there is no returning payout or it keeps moving", async () => {
    expect(await t.uow.run((r) => linkRefund(r, [], { depositId: newId(), userId: ADA, amount: AMOUNT, now: clock.now() }))).toBe(false);
    await returning();
    const stuck = await t.uow.run((r) => {
      const racing: Repos = { ...r, payouts: { ...r.payouts, advance: async () => false } };
      return linkRefund(racing, [], { depositId: newId(), userId: ADA, amount: AMOUNT, now: clock.now() });
    });
    expect(stuck).toBe(false);
    expect((await read()).state).toBe("returning");
  });
});
