import { newId, ngn, ok, rejected, unknown, usd, type Chain, type ProviderPayoutStatus, type Usd } from "@settle/contracts";
import { depositEntry, holder, payoutReserveEntry, userAvailable, userReserved } from "@settle/domain";
import { createFakeChain, createFakeOfframp, FixedClock, type FakeChain } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { ChainObserver, Logger, OfframpProvider, OfframpView, WalletProvider } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { RECON_PASS_TIMEOUT_MS, runReconciliation, type ReconDeps } from "./run.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const CAT = "0192f0a0-0000-7000-8000-000000000003";
const ADMIN = "0192f0a0-0000-7000-8000-0000000000a1";
const ADA_ADDR = "0xada0000000000000000000000000000000000ada";
const BOB_ADDR = "0xb0b0000000000000000000000000000000000b0b";
/** The fake chain cannot read an address ending `dead`: it is left out of `tokenBalances`. */
const CAT_ADDR = "0xca7000000000000000000000000000000000dead";
const FEE = `0x${"fe".repeat(20)}`;
const ADA_HOLDER = holder("fake", "acct-ada", "USDC");
const CAT_HOLDER = holder("fake", "acct-cat", "USDC");
const T0 = new Date("2026-12-10T10:00:00Z");
const $ = (dollars: number): Usd => usd(BigInt(Math.round(dollars * 1_000_000)));
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };

let chain: FakeChain;
let clock: FixedClock;
let logs: Array<{ level: string; event: string } & Record<string, unknown>>;
/** What the provider says about each payout (the offramp reference is the payout id). */
/** `rejected` stands for any refusal but not-found (an expired key answers PROVIDER_REJECTED); unset is not-found. */
let providerStatus: Map<string, ProviderPayoutStatus | "unknown" | "rejected">;
/** The wallet provider's answer for any account, and how often it was asked. */
let providerBalance: Usd | "unknown";
let balanceCalls: string[];
let bankId = "";
let tx = 0;

const log: Logger = {
  info: (event, f) => void logs.push({ level: "info", event, ...f }),
  warn: (event, f) => void logs.push({ level: "warn", event, ...f }),
  error: (event, f) => void logs.push({ level: "error", event, ...f }),
  child: () => log,
};

const fakeOfframp = createFakeOfframp();
const offramp: OfframpProvider = {
  manifest: fakeOfframp.manifest,
  quote: (i) => fakeOfframp.quote(i),
  initiate: (i) => fakeOfframp.initiate(i),
  async status(payoutId) {
    const s = providerStatus.get(payoutId);
    if (s === undefined) return rejected<OfframpView>("PAYOUT_NOT_FOUND", "no such payout");
    if (s === "unknown") return unknown<OfframpView>("timeout");
    if (s === "rejected") return rejected<OfframpView>("PROVIDER_REJECTED", "credentials refused");
    return ok({ status: s, providerRate: "1416.74", ngnOut: ngn(0n), deposit: null, feeUsd: null, depositTxHash: null });
  },
};

const wallet = (): WalletProvider =>
  ({
    async balances(providerAccountId: string) {
      balanceCalls.push(providerAccountId);
      if (providerBalance === "unknown") return unknown("timeout");
      return ok([{ chain: "base" as Chain, asset: "USDC" as const, amount: providerBalance }]);
    },
  }) as unknown as WalletProvider;

/** The fake chain with some methods replaced (spreading the class instance would drop its methods). */
const observerWith = (over: Partial<ChainObserver>): ChainObserver => ({
  head: (c) => chain.head(c),
  txReceipt: (c, h) => chain.txReceipt(c, h),
  transfersInTx: (c, h) => chain.transfersInTx(c, h),
  transfersTo: (c, a, f) => chain.transfersTo(c, a, f),
  tokenBalances: (c, a, b) => chain.tokenBalances(c, a, b),
  ...over,
});
const unreadable = observerWith({ tokenBalances: async () => unknown("rpc down") });

const deps = (over: Partial<ReconDeps> = {}): ReconDeps => ({
  uow: t.uow,
  clock,
  observer: chain,
  wallet: wallet(),
  offramp,
  feeRecipient: FEE,
  chains: ["base"],
  log,
  ...over,
});

/** One scheduled run now; the clock then moves on a quarter hour. */
async function run(over: Partial<ReconDeps> = {}, runId = newId()) {
  const r = await runReconciliation(deps(over), { runId, trigger: "scheduled", requestedBy: null });
  clock.advance(15 * 60_000);
  return { ...r, runId };
}

async function addWallet(userId: string, acct: string, address: string): Promise<void> {
  await t.owner`insert into wallet_accounts (id, user_id, provider, provider_account_id) values (${newId()}, ${userId}, 'fake', ${acct})`;
  await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('base', ${address}, ${userId}, ${acct})`;
}

/** A confirmed deposit in the ledger only (the chain's balance is set separately). */
async function credit(userId: string, acct: string, amount: Usd): Promise<void> {
  await t.uow.run(async (r) => {
    await r.ledger.ensureAccount(holder("fake", acct, "USDC"), "holder");
    await r.ledger.ensureAccount(userAvailable(userId), "user_available");
    await r.ledger.post(
      depositEntry({ userId, provider: "fake", providerAccountId: acct, asset: "USDC", chain: "base", txHash: `0x${(++tx).toString(16).padStart(64, "0")}`, logIndex: 0, amount }),
    );
  });
}

async function payout(userId: string, state: string, amount: Usd, updatedAt = T0): Promise<string> {
  const id = newId();
  const q = newId();
  await t.owner`insert into payout_quotes (id, user_id, bank_account_id, amount_usd, fee_bps, fee_usd, provider_rate, effective_rate, ngn_gross_kobo,
      fee_ngn_kobo, ngn_net_kobo, expires_at, provider_expires_at, fee_version, risk_version, limits_version)
    values (${q}, ${userId}, ${bankId}, ${String(amount)}, 0, 0, '1416.74', '1416.74', 100, 0, 100, ${T0}, ${T0}, 1, 1, 1)`;
  await t.owner`insert into payouts (id, user_id, serial, quote_id, bank_account_id, bank_label, amount_usd, fee_usd, fee_bps,
      ngn_net_kobo, effective_rate, funding_mode, state, fee_version, risk_version, limits_version, created_at, updated_at)
    values (${id}, ${userId}, ${`S-${id}`}, ${q}, ${bankId}, 'GTBank 6789', ${String(amount)}, 0, 0, 100, '1416.74', 'deposit_address', ${state}, 1, 1, 1, ${updatedAt}, ${updatedAt})`;
  return id;
}

async function reserve(payoutId: string, userId: string, amount: Usd): Promise<void> {
  await t.uow.run(async (r) => {
    await r.ledger.ensureAccount(userAvailable(userId), "user_available");
    await r.ledger.ensureAccount(userReserved(userId), "user_reserved");
    await r.ledger.post(payoutReserveEntry({ payoutId, userId, amount }));
  });
}

const cases = () => t.uow.run((r) => r.recon.listCases({}));
const events = (caseId: string) => t.uow.run((r) => r.recon.caseEvents(caseId));
const count = async (table: string): Promise<number> => (await t.owner.unsafe<{ n: number }[]>(`select count(*)::int as n from ${table}`))[0]?.n ?? -1;
const runRow = async (id: string) => (await t.uow.run((r) => r.recon.recentRuns(50))).find((x) => x.id === id);

beforeEach(async () => {
  chain = createFakeChain();
  await chain.setHead(1_000n);
  clock = new FixedClock(T0);
  logs = [];
  providerStatus = new Map();
  providerBalance = $(90);
  balanceCalls = [];
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob'), (${CAT}, 'cat', 'Cat')`;
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values ('risk_settings', 1, ${t.owner.json(RISK as never)}, '1970-01-01', 'seed', 'test')`;
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: T0 }));
  bankId = (await t.owner<{ id: string }[]>`select id from bank_accounts`)[0]?.id ?? "";
  await addWallet(ADA, "acct-ada", ADA_ADDR);
});

describe("wallet checks", () => {
  it("a matching wallet opens nothing", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(100));
    const a = await run();
    const b = await run();
    expect(a).toMatchObject({ status: "completed", found: 0, opened: 0 });
    expect(b).toMatchObject({ status: "completed", found: 0, opened: 0 });
    expect(await cases()).toEqual([]);
    expect(await runRow(a.runId)).toMatchObject({ status: "completed", walletsChecked: 1, walletsUnchecked: 0, blockNumber: 988n });
  });

  it("a funded cash-out in flight opens no shortfall case", async () => {
    // $100 in, $60 cashed out: the money has left the chain but the holder is not yet debited (Review Focus 1).
    await credit(ADA, "acct-ada", $(100));
    const p = await payout(ADA, "funded", $(60));
    await reserve(p, ADA, $(60));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(40));
    expect(await run()).toMatchObject({ status: "completed", found: 0, opened: 0 });
    expect(await run()).toMatchObject({ status: "completed", found: 0, opened: 0 });
    expect(await cases()).toEqual([]);
  });

  it("a shortfall seen in two runs opens one critical case with the provider balance as evidence", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    expect(await run()).toMatchObject({ status: "completed", found: 1, opened: 0 });
    expect(await cases()).toEqual([]);
    expect(balanceCalls).toEqual([]);
    expect(await run()).toMatchObject({ status: "completed", found: 1, opened: 1 });
    const [c, ...rest] = await cases();
    expect(rest).toEqual([]);
    expect(c).toMatchObject({ kind: "wallet_shortfall", subjectKey: ADA_HOLDER, userId: ADA, severity: "critical", status: "open", amount: $(10), ledger: $(100), chain: $(90) });
    // The second witness is asked once, when the case opens.
    expect(balanceCalls).toEqual(["acct-ada"]);
    const ev = await events(c?.id ?? "");
    expect(ev.map((e) => e.event)).toEqual(["opened"]);
    expect(ev[0]?.detail).toMatchObject({ provider: String($(90)) });
    expect(logs.filter((l) => l.event === "recon.case_opened")).toEqual([{ level: "error", event: "recon.case_opened", serial: c?.serial, kind: "wallet_shortfall", severity: "critical" }]);
    // Seen again: updated, never re-opened, and the provider is not asked again.
    expect(await run()).toMatchObject({ found: 1, opened: 0 });
    expect(balanceCalls).toEqual(["acct-ada"]);
    expect((await events(c?.id ?? "")).map((e) => e.event)).toEqual(["opened", "seen"]);
  });

  it("an unknown second witness is recorded as unknown", async () => {
    providerBalance = "unknown";
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    await run();
    await run();
    const [c] = await cases();
    expect((await events(c?.id ?? ""))[0]?.detail).toMatchObject({ provider: "unknown" });
  });

  it("a shortfall seen once opens nothing", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    await run();
    await chain.setBalance("base", ADA_ADDR, "USDC", $(100));
    expect(await run()).toMatchObject({ found: 0, opened: 0 });
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    expect(await run()).toMatchObject({ found: 1, opened: 0 });
    expect(await cases()).toEqual([]);
  });

  it("a surplus opens a warn case and is never explained by in-flight items", async () => {
    await credit(ADA, "acct-ada", $(100));
    const p = await payout(ADA, "funded", $(60));
    await reserve(p, ADA, $(60));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(105));
    await run();
    expect(await run()).toMatchObject({ found: 1, opened: 1 });
    expect(await cases()).toMatchObject([{ kind: "wallet_surplus", subjectKey: ADA_HOLDER, severity: "warn", amount: $(5) }]);
    expect(logs.filter((l) => l.event === "recon.case_opened")).toMatchObject([{ level: "info", kind: "wallet_surplus", severity: "warn" }]);
  });

  it("an unreadable wallet is unchecked, never zero, and the run is partial", async () => {
    await addWallet(CAT, "acct-cat", CAT_ADDR);
    await credit(CAT, "acct-cat", $(70));
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(100));
    const a = await run();
    const b = await run();
    expect(a).toMatchObject({ status: "partial", found: 0, opened: 0 });
    expect(b).toMatchObject({ status: "partial", found: 0, opened: 0 });
    expect(await runRow(a.runId)).toMatchObject({ walletsChecked: 1, walletsUnchecked: 1 });
    expect(await t.uow.run((r) => r.recon.observation(a.runId, "wallet_shortfall", CAT_HOLDER))).toMatchObject({ direction: "unchecked", amount: 0n, ledger: null, chain: null });
    expect(await cases()).toEqual([]);
  });

  it("an address read without its USDC entry is unchecked, never zero", async () => {
    await credit(ADA, "acct-ada", $(100));
    const onlyUsdt = observerWith({ tokenBalances: async (_c, a) => ok(a.map((address) => ({ address, asset: "USDT" as const, amount: $(1) }))) });
    expect(await run({ observer: onlyUsdt })).toMatchObject({ status: "partial", found: 0 });
    expect(await run({ observer: onlyUsdt })).toMatchObject({ status: "partial", found: 0, opened: 0 });
    expect(await cases()).toEqual([]);
  });

  it("an unchecked wallet does not clear its open case", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    await run();
    await run();
    const [opened] = await cases();
    expect(await run({ observer: unreadable })).toMatchObject({ status: "partial", found: 0 });
    const [c] = await cases();
    expect(c).toMatchObject({ id: opened?.id, status: "open", clearedAt: null });
    expect((await events(c?.id ?? "")).map((e) => e.event)).toEqual(["opened"]);
  });

  it("a failed head read leaves every wallet unchecked", async () => {
    await credit(ADA, "acct-ada", $(100));
    let asked = 0;
    const r = await run({ observer: observerWith({ head: async () => unknown("rpc down"), tokenBalances: async () => (asked++, ok([])) }) });
    expect(r).toMatchObject({ status: "partial", found: 0 });
    expect(asked).toBe(0);
    expect(await runRow(r.runId)).toMatchObject({ walletsChecked: 0, walletsUnchecked: 1, ledgerTotal: null, chainTotal: null });
  });

  it("a shortfall seen, then unread, then seen again opens a case", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    await run();
    await run({ observer: unreadable });
    expect(await run()).toMatchObject({ found: 1, opened: 1 });
    expect(await cases()).toMatchObject([{ kind: "wallet_shortfall", subjectKey: ADA_HOLDER }]);
  });

  it("a shortfall seen in two partial runs opens a case", async () => {
    await addWallet(CAT, "acct-cat", CAT_ADDR);
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    expect(await run()).toMatchObject({ status: "partial", found: 1, opened: 0 });
    expect(await run()).toMatchObject({ status: "partial", found: 1, opened: 1 });
    expect(await cases()).toMatchObject([{ kind: "wallet_shortfall", subjectKey: ADA_HOLDER }]);
  });

  it("a fee wallet difference seen once opens nothing; seen twice opens a fee_wallet case", async () => {
    await chain.setBalance("base", FEE, "USDC", $(3));
    expect(await run()).toMatchObject({ found: 1, opened: 0 });
    expect(await cases()).toEqual([]);
    expect(await run()).toMatchObject({ found: 1, opened: 1 });
    expect(await cases()).toMatchObject([{ kind: "fee_wallet", subjectKey: "settle:fee_wallet", userId: null, severity: "warn", amount: $(3), ledger: 0n, chain: $(3) }]);
  });

  it("an unread fee wallet is unchecked and the run is partial", async () => {
    const r = await run({ observer: observerWith({ tokenBalances: async (c, a, b) => (a.includes(FEE) ? unknown("rpc down") : chain.tokenBalances(c, a, b)) }) });
    expect(r).toMatchObject({ status: "partial" });
    expect(await t.uow.run((x) => x.recon.observation(r.runId, "fee_wallet", "settle:fee_wallet"))).toMatchObject({ direction: "unchecked" });
  });

  it("a variance that disappears marks the case cleared and leaves it open", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    await run();
    await run();
    await chain.setBalance("base", ADA_ADDR, "USDC", $(100));
    const at = clock.now();
    expect(await run()).toMatchObject({ found: 0, opened: 0 });
    const [c] = await cases();
    expect(c).toMatchObject({ status: "open", clearedAt: at });
    expect((await events(c?.id ?? "")).map((e) => e.event)).toEqual(["opened", "cleared"]);
  });

  it("a variance that comes back resets cleared_at", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    await run();
    await run();
    await chain.setBalance("base", ADA_ADDR, "USDC", $(100));
    await run();
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    await run();
    await run();
    const [c, ...rest] = await cases();
    expect(rest).toEqual([]);
    expect(c).toMatchObject({ status: "open", clearedAt: null });
    const ev = await events(c?.id ?? "");
    expect(ev.map((e) => e.event)).toEqual(["opened", "cleared", "seen"]);
    expect(ev[2]?.detail).toMatchObject({ recurred: true });
  });

  it("the run stores ledger_total and chain_total over the checked wallets", async () => {
    await addWallet(BOB, "acct-bob", BOB_ADDR);
    await addWallet(CAT, "acct-cat", CAT_ADDR);
    await credit(ADA, "acct-ada", $(100));
    await credit(BOB, "acct-bob", $(50));
    await credit(CAT, "acct-cat", $(70));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(100));
    await chain.setBalance("base", BOB_ADDR, "USDC", $(45));
    const r = await run();
    expect(await runRow(r.runId)).toMatchObject({ status: "partial", walletsChecked: 2, walletsUnchecked: 1, ledgerTotal: $(150), chainTotal: $(145), found: 1 });
  });
});

describe("ledger and payout checks", () => {
  it("a negative user balance opens a critical case on the first run", async () => {
    // A reservation with no deposit behind it: available goes $5 below zero (the reservation itself is matched).
    const p = await payout(ADA, "reserved", $(5));
    await reserve(p, ADA, $(5));
    expect(await run()).toMatchObject({ found: 1, opened: 1 });
    expect(await cases()).toMatchObject([{ kind: "negative_balance", subjectKey: userAvailable(ADA), userId: ADA, severity: "critical", amount: $(5) }]);
  });

  it("a reserve mismatch and a stuck payout open on the first run, and clear when gone", async () => {
    const done = await payout(ADA, "completed", $(4), new Date(T0.getTime() - 3_600_000));
    providerStatus.set(done, "completed");
    await credit(ADA, "acct-ada", $(10));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(10));
    await reserve(done, ADA, $(4));
    const slow = await payout(ADA, "processing", $(2), new Date(T0.getTime() - 3_600_000));
    providerStatus.set(slow, "processing");
    await run();
    expect((await cases()).map((c) => [c.kind, c.subjectKey, c.severity]).sort()).toEqual([
      ["reserve_mismatch", userReserved(ADA), "critical"],
      ["stuck_payout", slow, "warn"],
    ]);
    await t.owner`update payouts set state = 'completed', updated_at = ${clock.now()} where id = ${slow}`;
    await run();
    const stuck = (await cases()).find((c) => c.kind === "stuck_payout");
    expect(stuck?.clearedAt).not.toBeNull();
  });

  it("a provider that says failed for a completed payout opens a payout_mismatch", async () => {
    const p = await payout(ADA, "completed", $(20), new Date(T0.getTime() - 20 * 60_000));
    providerStatus.set(p, "failed");
    expect(await run()).toMatchObject({ found: 1, opened: 1 });
    expect(await cases()).toMatchObject([{ kind: "payout_mismatch", subjectKey: p, userId: ADA, severity: "critical", amount: $(20) }]);
    const [row] = await t.owner<{ recon_checked_at: Date | null }[]>`select recon_checked_at from payouts where id = ${p}`;
    expect(row?.recon_checked_at).not.toBeNull();
  });

  it("matching provider statuses open nothing and are checked once", async () => {
    const a = await payout(ADA, "completed", $(20), new Date(T0.getTime() - 20 * 60_000));
    const b = await payout(ADA, "returned", $(20), new Date(T0.getTime() - 20 * 60_000));
    const c = await payout(ADA, "failed", $(20), new Date(T0.getTime() - 20 * 60_000));
    providerStatus.set(a, "completed").set(b, "reversed").set(c, "blocked");
    expect(await run()).toMatchObject({ found: 0, opened: 0 });
    expect(await t.owner`select id from payouts where recon_checked_at is null`).toHaveLength(0);
  });

  it("a payout_mismatch case is never marked cleared", async () => {
    const p = await payout(ADA, "completed", $(20), new Date(T0.getTime() - 20 * 60_000));
    providerStatus.set(p, "failed");
    await run();
    providerStatus.set(p, "completed");
    expect(await run()).toMatchObject({ found: 0, opened: 0 });
    const [c] = await cases();
    expect(c).toMatchObject({ kind: "payout_mismatch", clearedAt: null, status: "open" });
    expect((await events(c?.id ?? "")).map((e) => e.event)).toEqual(["opened"]);
  });

  it("an unknown provider status leaves the payout for the next run", async () => {
    const p = await payout(ADA, "completed", $(20), new Date(T0.getTime() - 20 * 60_000));
    providerStatus.set(p, "unknown");
    expect(await run()).toMatchObject({ status: "completed", found: 0, opened: 0 });
    expect((await t.owner<{ c: Date | null }[]>`select recon_checked_at as c from payouts where id = ${p}`)[0]?.c).toBeNull();
    providerStatus.set(p, "completed");
    await run();
    expect((await t.owner<{ c: Date | null }[]>`select recon_checked_at as c from payouts where id = ${p}`)[0]?.c).not.toBeNull();
    expect(await cases()).toEqual([]);
  });

  it("a PROVIDER_REJECTED answer leaves the payout unmarked and opens no case", async () => {
    const p = await payout(ADA, "completed", $(20), new Date(T0.getTime() - 20 * 60_000));
    providerStatus.set(p, "rejected");
    expect(await run()).toMatchObject({ status: "completed", found: 0, opened: 0 });
    expect(await cases()).toEqual([]);
    const [row] = await t.owner<{ checked: Date | null; tried: Date | null }[]>`select recon_checked_at as checked, recon_tried_at as tried from payouts where id = ${p}`;
    expect(row).toEqual({ checked: null, tried: T0 });
    expect(logs).toContainEqual({ level: "warn", event: "recon.payout_unread", payoutId: p, outcome: "rejected", code: "PROVIDER_REJECTED" });
  });

  it("a payout the provider does not know opens a payout_mismatch (not_found)", async () => {
    const p = await payout(ADA, "completed", $(20), new Date(T0.getTime() - 20 * 60_000));
    expect(await run()).toMatchObject({ found: 1, opened: 1 });
    const [c] = await cases();
    expect(c).toMatchObject({ kind: "payout_mismatch", subjectKey: p });
    expect((await events(c?.id ?? ""))[0]?.detail).toMatchObject({ ours: "completed", provider: "not_found" });
  });

  it("a payout refused at initiate is never asked about; one given up before the call matches not_found", async () => {
    const refused = await payout(ADA, "failed", $(20), new Date(T0.getTime() - 20 * 60_000));
    await t.owner`update payouts set failure_reason = 'initiate_rejected:PAYOUT_DECLINED' where id = ${refused}`;
    const noBank = await payout(ADA, "failed", $(20), new Date(T0.getTime() - 20 * 60_000));
    await t.owner`update payouts set failure_reason = 'bank_account_unavailable' where id = ${noBank}`;
    let asked: string[] = [];
    const counting: OfframpProvider = { ...offramp, status: (id) => (asked.push(id), offramp.status(id)) };
    expect(await run({ offramp: counting })).toMatchObject({ found: 0, opened: 0 });
    expect(asked).toEqual([noBank]);
    expect(await cases()).toEqual([]);
    expect(logs.filter((l) => l.level === "error")).toEqual([]);
    expect((await t.owner<{ c: Date | null }[]>`select recon_checked_at as c from payouts where id = ${noBank}`)[0]?.c).not.toBeNull();
    // One the provider does know about, though we never recorded the initiate, is still compared.
    const known = await payout(ADA, "failed", $(20), new Date(T0.getTime() - 20 * 60_000));
    await t.owner`update payouts set failure_reason = 'wallet_unavailable' where id = ${known}`;
    providerStatus.set(known, "completed");
    asked = [];
    expect(await run({ offramp: counting })).toMatchObject({ found: 1, opened: 1 });
    expect(asked).toEqual([known]);
    // An initiated payout the provider does not know is still a mismatch.
    const lost = await payout(ADA, "failed", $(20), new Date(T0.getTime() - 20 * 60_000));
    await t.owner`update payouts set initiated_at = ${T0} where id = ${lost}`;
    expect(await run({ offramp: counting })).toMatchObject({ found: 1, opened: 1 });
  });

  it("an unknown status records the try, so the payout rotates behind fresh ones", async () => {
    const p = await payout(ADA, "completed", $(20), new Date(T0.getTime() - 20 * 60_000));
    providerStatus.set(p, "unknown");
    await run();
    expect((await t.owner<{ tried: Date | null }[]>`select recon_tried_at as tried from payouts where id = ${p}`)[0]?.tried).toEqual(T0);
  });

  it("a payout that turned terminal less than 10 minutes ago waits", async () => {
    const p = await payout(ADA, "completed", $(20), new Date(T0.getTime() - 5 * 60_000));
    providerStatus.set(p, "failed");
    expect(await run()).toMatchObject({ found: 0 });
    expect(await cases()).toEqual([]);
  });

  it("nothing in a run posts a journal entry", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    const p = await payout(ADA, "reserved", $(5));
    await reserve(p, ADA, $(500));
    const before = await count("journal_entries");
    await run();
    expect(await run()).toMatchObject({ opened: 1 });
    expect((await cases()).length).toBeGreaterThan(1);
    expect(await count("journal_entries")).toBe(before);
  });
});

describe("run lifecycle", () => {
  it("a run left running past its deadline plus 5 minutes is marked abandoned and the next run proceeds", async () => {
    const stale = newId();
    const startedAt = new Date(T0.getTime() - RECON_PASS_TIMEOUT_MS - 5 * 60_000 - 1_000);
    await t.uow.run((r) => r.recon.startRun({ id: stale, label: "REC-old", trigger: "scheduled", requestedBy: null, startedAt, staleBefore: startedAt }));
    const r = await run();
    expect(r.status).toBe("completed");
    expect(await runRow(stale)).toMatchObject({ status: "failed", errorCode: "abandoned" });
    expect(await runRow(r.runId)).toMatchObject({ status: "completed", label: "REC-1210-1100" });
  });

  it("a second run while one is running is busy and writes nothing", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    const other = newId();
    const startedAt = new Date(T0.getTime() - 60_000);
    await t.uow.run((r) => r.recon.startRun({ id: other, label: "REC-x", trigger: "scheduled", requestedBy: null, startedAt, staleBefore: startedAt }));
    const before = { runs: await count("recon_runs"), obs: await count("recon_observations"), cases: await count("recon_cases") };
    expect(await run()).toMatchObject({ status: "busy", found: 0, opened: 0 });
    expect({ runs: await count("recon_runs"), obs: await count("recon_observations"), cases: await count("recon_cases") }).toEqual(before);
  });

  it("a requested run starts with its id, trigger manual and requester", async () => {
    const id = newId();
    await t.uow.run((r) => r.recon.requestRun({ id, requestedBy: ADMIN, at: T0 }));
    const r = await runReconciliation(deps(), { runId: id, trigger: "manual", requestedBy: ADMIN });
    expect(r.status).toBe("completed");
    expect(await runRow(id)).toMatchObject({ status: "completed", trigger: "manual", requestedBy: ADMIN });
  });

  it("a run past its deadline fails as deadline, not stopped", async () => {
    const r = await run({ signal: AbortSignal.abort(new DOMException("deadline", "TimeoutError")) });
    expect(r.status).toBe("failed");
    expect(await runRow(r.runId)).toMatchObject({ status: "failed", errorCode: "deadline" });
  });

  it("a run abandoned mid-pass stops and writes nothing more", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    const p = await payout(ADA, "completed", $(20), new Date(T0.getTime() - 20 * 60_000));
    providerStatus.set(p, "failed");
    const runId = newId();
    // While it reads the chain, a later start marks it abandoned.
    const abandoning = observerWith({
      tokenBalances: async (c, a, b) => {
        await t.owner`update recon_runs set status = 'failed', error_code = 'abandoned', finished_at = ${T0} where id = ${runId}`;
        return chain.tokenBalances(c, a, b);
      },
    });
    const r = await run({ observer: abandoning }, runId);
    expect(r.status).toBe("failed");
    expect(await runRow(runId)).toMatchObject({ status: "failed", errorCode: "abandoned", found: 0 });
    expect(await count("recon_observations")).toBe(0);
    expect(await count("recon_cases")).toBe(0);
    expect(logs).toContainEqual({ level: "warn", event: "recon.run_abandoned", runId });
  });

  it("a run cut short by its signal fails and writes no more", async () => {
    await credit(ADA, "acct-ada", $(100));
    await chain.setBalance("base", ADA_ADDR, "USDC", $(90));
    const stop = new AbortController();
    stop.abort();
    const r = await run({ signal: stop.signal });
    expect(r.status).toBe("failed");
    expect(await runRow(r.runId)).toMatchObject({ status: "failed", errorCode: "stopped" });
    expect(await count("recon_observations")).toBe(0);
  });
});
