import { newId, ngn, parseUsd, usd, type FeatureFlags, type Usd } from "@settle/contracts";
import { depositEntry, holder, payoutReserveEntry, userAvailable, userReserved } from "@settle/domain";
import { createFakeChain, createFakeOfframp, createFakeWallet, memoryStore, type FakeChain, type FakeOfframp, type FakeStore, type FixedClock } from "@settle/fakes";
import type { OutboxMessage } from "@settle/persistence";
import type { FundingMode, PayoutRecord, WalletProvider } from "@settle/ports";
import { randomBytes } from "node:crypto";
import type { WorkerDeps } from "../types.js";
import type { Harness } from "./harness.js";

export const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
/** Kobo per USD at the fake offramp's rate (1416.74). */
const RATE_KOBO = 141_674n;
export const ACCOUNT_NUMBER = "0123456789";
export const ACCOUNT_NAME = "ADA OKONKWO";

async function config(h: Harness, kind: string, version: number, value: unknown, from: Date | string): Promise<void> {
  await h.t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${h.t.owner.json(value as never)}, ${from instanceof Date ? from.toISOString() : from}, 'seed', 'test')`;
}

/** Version 1 of every config kind, in effect since 1970. */
export async function seedConfig(h: Harness, flags: Partial<FeatureFlags> = {}): Promise<void> {
  await config(h, "fee_schedule", 1, { cashoutFeeBps: 80 }, "1970-01-01");
  await config(h, "limit_tiers", 1, LIMITS, "1970-01-01");
  await config(h, "risk_settings", 1, RISK, "1970-01-01");
  await config(h, "feature_flags", 1, { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true, ...flags }, "1970-01-01");
}

/**
 * Version 1 of `risk_settings` and `limit_tiers` as Phase 4 stored them (before migration 0026 added keys), and a
 * whole version 2 of each in effect now: a payout made under version 1 must still read and move (I1).
 */
export async function seedPhase4Config(h: Harness): Promise<void> {
  const phase5Keys = new Set(["recoveryHoldSeconds", "recoveryAttemptSeconds", "notMeTokenTtlSeconds", "bvnMinConfidence", "sanctionsMinAddresses", "sanctionsMaxDropPct"]);
  const phase4Risk = Object.fromEntries(Object.entries(RISK).filter(([k]) => !phase5Keys.has(k)));
  const phase4Limits = { tiers: Object.fromEntries(Object.entries(LIMITS.tiers).map(([k, t]) => [k, { dailyUsd: t.dailyUsd, perTxUsd: t.perTxUsd }])) };
  await config(h, "fee_schedule", 1, { cashoutFeeBps: 80 }, "1970-01-01");
  await config(h, "limit_tiers", 1, phase4Limits, "1970-01-01");
  await config(h, "risk_settings", 1, phase4Risk, "1970-01-01");
  await config(h, "feature_flags", 1, { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }, "1970-01-01");
  await config(h, "limit_tiers", 2, LIMITS, "2000-01-01");
  await config(h, "risk_settings", 2, RISK, "2000-01-01");
}

/** Appends a feature_flags version in effect from `from`. */
export async function setFlags(h: Harness, version: number, flags: FeatureFlags, from: Date): Promise<void> {
  await config(h, "feature_flags", version, flags, from);
}

/** Wallet, chain and offramp fakes on one in-memory store: the offramp sees deposits the wallet sends. */
export type PayoutFakes = {
  store: FakeStore;
  chain: FakeChain;
  wallet: WalletProvider;
  offramp: FakeOfframp;
  /** Every `transfer` call that reached the wallet. */
  transfers: Array<{ to: string; amount: Usd }>;
  /** Replaces what happens after the real fake transfer ran (default: return its outcome). */
  afterTransfer: ((outcome: Awaited<ReturnType<WalletProvider["transfer"]>>) => Promise<Awaited<ReturnType<WalletProvider["transfer"]>>>) | null;
};

/**
 * Wallets `seedPayout` inserted straight into the database, by provider account id. The fake wallet
 * refuses a transfer from an account it never created, so `payoutFakes` registers these on first use.
 */
const seededWallets = new Map<string, string>();

/** Lets the fake wallet send from an account seeded straight into the database (see `seededWallets`). */
export async function registerSeededWallet(fakes: PayoutFakes, providerAccountId: string, address: string): Promise<void> {
  seededWallets.set(providerAccountId, address);
  await fakes.store.put("wallet-account-base", providerAccountId, address);
}

export function payoutFakes(clock: FixedClock, opts: { offrampStore?: FakeStore } = {}): PayoutFakes {
  const store = memoryStore();
  const chain = createFakeChain({ store });
  const inner = createFakeWallet({ store, chain });
  const fakes: PayoutFakes = {
    store,
    chain,
    offramp: createFakeOfframp({ store: opts.offrampStore ?? store, chain, clock }),
    transfers: [],
    afterTransfer: null,
    wallet: {
      ...inner,
      async transfer(i) {
        fakes.transfers.push({ to: i.to, amount: i.amount });
        const seeded = seededWallets.get(i.providerAccountId);
        if (seeded !== undefined) await store.put("wallet-account-base", i.providerAccountId, seeded);
        const out = await inner.transfer(i);
        return fakes.afterTransfer ? fakes.afterTransfer(out) : out;
      },
    },
  };
  return fakes;
}

export function payoutDeps(h: Harness, clock: FixedClock, fakes: PayoutFakes, over: Partial<WorkerDeps> = {}): WorkerDeps {
  return h.deps({ clock, wallet: fakes.wallet, offramp: fakes.offramp, observer: fakes.chain, ...over });
}

export type SeededPayout = { payoutId: string; userId: string; address: string; providerAccountId: string; serial: string; amount: Usd; email: string };

/**
 * A user with a ready wallet, a verified bank account and `credit` dollars, and a payout of `amount` in
 * `reserved` with its reserve posted and `payout.initiate` enqueued, exactly as confirm leaves it.
 */
export async function seedPayout(
  h: Harness,
  clock: FixedClock,
  opts: { amount: string; credit?: string; fundingMode?: FundingMode },
): Promise<SeededPayout> {
  const now = clock.now();
  const userId = newId();
  const address = `0x${randomBytes(20).toString("hex")}`;
  const providerAccountId = `fake-acct-${randomBytes(4).toString("hex")}`;
  const amount = parseUsd(opts.amount);
  const credit = parseUsd(opts.credit ?? "100.00");
  const fee = usd((amount * 80n) / 10_000n);
  const ngnNet = ngn(((amount - fee) * RATE_KOBO) / 1_000_000n);
  const payoutId = newId();
  const quoteId = newId();
  const serial = `STL-${randomBytes(4).toString("hex").toUpperCase()}`;
  const email = `ada.${randomBytes(4).toString("hex")}@example.com`;
  seededWallets.set(providerAccountId, address);
  const deps = h.deps({ clock });
  await deps.uow.run(async (r) => {
    await r.accounts.insertUser({ id: userId, username: `u${randomBytes(4).toString("hex")}`, displayName: "Ada Okonkwo", now });
    await r.accounts.insertContact({ userId, contact: { kind: "email", value: email } });
    await r.accounts.insertWallet({ userId, provider: "fake", providerAccountId, addresses: [{ chain: "base", address }], now });
    await r.ledger.ensureAccount(holder("fake", providerAccountId, "USDC"), "holder");
    await r.accounts.setWalletStatus(userId, "ready");
    await r.accounts.insertBankAccount({ userId, bankCode: "058", accountNumber: ACCOUNT_NUMBER, accountName: ACCOUNT_NAME, verified: true, now });
    await r.ledger.ensureAccount(userAvailable(userId), "user_available");
    await r.ledger.post(
      depositEntry({ userId, provider: "fake", providerAccountId, asset: "USDC", chain: "base", txHash: `0x${randomBytes(32).toString("hex")}`, logIndex: 0, amount: credit }),
    );
  });
  const [bank] = await h.t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${userId}`;
  if (!bank) throw new Error("no bank account");
  await deps.uow.run(async (r) => {
    const versions = { feeVersion: 1, riskVersion: 1, limitsVersion: 1 };
    await r.payouts.insertQuote({
      id: quoteId, userId, bankAccountId: bank.id, amountUsd: amount, feeBps: 80, feeUsd: fee, providerRate: "1416.74", effectiveRate: "1416.74",
      ngnGrossKobo: ngnNet, feeNgnKobo: ngn(0n), ngnNetKobo: ngnNet, expiresAt: new Date(now.getTime() + 60_000),
      providerExpiresAt: new Date(now.getTime() + 60_000), createdAt: now, ...versions,
    });
    const inserted = await r.payouts.insert({
      id: payoutId, userId, serial, quoteId, bankAccountId: bank.id, bankLabel: "GTBank ···6789", amountUsd: amount, feeUsd: fee, feeBps: 80,
      ngnNetKobo: ngnNet, effectiveRate: "1416.74", fundingMode: opts.fundingMode ?? "deposit_address", createdAt: now, ...versions,
    });
    if (!inserted) throw new Error("serial collision");
    await r.ledger.ensureAccount(userReserved(userId), "user_reserved");
    await r.ledger.post(payoutReserveEntry({ payoutId, userId, amount }));
    // Due now by the database's clock (the claim's), whatever the test clock says.
    await r.outbox.enqueue({ topic: "payout.initiate", key: payoutId, payload: { payoutId } });
  });
  return { payoutId, userId, address: address.toLowerCase(), providerAccountId, serial, amount, email };
}

export const msgFor = (topic: string, payoutId: string): OutboxMessage => ({ id: newId(), topic, key: payoutId, payload: { payoutId }, attempts: 0 });

export async function payout(h: Harness, payoutId: string): Promise<PayoutRecord> {
  const p = await h.deps().uow.run((r) => r.payouts.get(payoutId));
  if (!p) throw new Error(`no payout ${payoutId}`);
  return p;
}

export async function balances(h: Harness, userId: string): Promise<{ available: bigint; reserved: bigint }> {
  return h.deps().uow.run(async (r) => ({ available: await r.ledger.balance(userAvailable(userId)), reserved: await r.ledger.balance(userReserved(userId)) }));
}

/** Kinds of the payout's journal entries, alphabetically. */
export async function entryKinds(h: Harness, payoutId: string): Promise<string[]> {
  const rows = await h.t.owner<{ kind: string }[]>`select kind from journal_entries where idempotency_key like ${`payout:${payoutId}:%`} order by kind`;
  return rows.map((r) => r.kind);
}

/** A credited deposit as the observer records one: its journal entry and its row, together. Returns the row's id. */
export async function seedCreditedDeposit(h: Harness, to: { userId: string; address: string; providerAccountId: string }, amount: Usd, now: Date): Promise<string> {
  const id = newId();
  const txHash = `0x${randomBytes(32).toString("hex")}`;
  await h.deps().uow.run(async (r) => {
    await r.ledger.ensureAccount(holder("fake", to.providerAccountId, "USDC"), "holder");
    await r.ledger.ensureAccount(userAvailable(to.userId), "user_available");
    const entry = depositEntry({ userId: to.userId, provider: "fake", providerAccountId: to.providerAccountId, asset: "USDC", chain: "base", txHash, logIndex: 0, amount });
    await r.ledger.post(entry);
    await r.deposits.insertDeposit({
      id, chain: "base", txHash, logIndex: 0, userId: to.userId, toAddress: to.address, tokenContract: `0x${"c".repeat(40)}`,
      asset: "USDC", rawAmount: amount, amount, status: "credited", entryKey: entry.idempotencyKey, createdAt: now,
    });
  });
  return id;
}
