import { newId, ngn, parseUsd, usd, type Usd } from "@settle/contracts";
import { depositEntry, holder, payoutReserveEntry, settleNetworkCosts, userAvailable, userReserved } from "@settle/domain";
import { createFakeChain, createFakeNotifier, createFakeScreening, createFakeWallet, FAKE_FEE_SINK, FixedClock, memoryStore, type FakeChain, type FakeStore } from "@settle/fakes";
import { pushKeys, pushOn, useTestDb } from "@settle/persistence/testing";
import type { Logger, ObservedTransfer, Repos, TransferCursor, TransferRecord, UnitOfWork, WalletProvider } from "@settle/ports";
import { randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { handleDepositHint, type DepositDeps } from "../deposits/recordDeposit.js";
import { requestStepUp } from "../identity/stepUp.js";
import { createIntent } from "../links/intents.js";
import { createLink } from "../links/links.js";
import { getPublicProfile } from "../profile/profile.js";
import { applyTransition } from "../payouts/applyTransition.js";
import { cleanPayerName } from "./applyTransition.js";
import { confirmTransfer } from "./confirm.js";
import { quoteSend } from "./quote.js";
import { quoteWithdraw } from "./quoteWithdraw.js";
import { resolveTransfers } from "./resolve.js";
import { sendTransfer, sendTransferDead, type SendTransferDeps } from "./send.js";
import { addWithdrawAddress, checkWithdrawAddress } from "./withdrawAddresses.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const TUNDE = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
const ADA_ADDR = "0x1200000000000000000000000000000000aaab34";
const TUNDE_ADDR = "0xb0b0000000000000000000000000000000000b0b";
const STRANGER = "0x5555555555555555555555555555555555555555";
const LIMITS = { tiers: { "1": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };
const BUFFER = parseUsd("0.10"); // the fake's $0.05 estimate x 1.5 is below the $0.10 minimum
const FEE = parseUsd("0.06"); // FAKE_NETWORK_FEE

const random = {
  bytes: (n: number) => new Uint8Array(randomBytes(n)),
  digits: (n: number) => Array.from({ length: n }, () => String(randomInt(10))).join(""),
};

let clock: FixedClock;
let store: FakeStore;
let chain: FakeChain;
let inner: WalletProvider;
let notifier: ReturnType<typeof createFakeNotifier>;
let calls: number;
/** Replaces the wallet's transfer for one test; the default runs the fake (money moves, 12 confirmations). */
let transferImpl: WalletProvider["transfer"];
let logs: Array<{ event: string } & Record<string, unknown>>;
let alerts: Array<Record<string, unknown>>;

const log: Logger = {
  info: (event, fields) => void logs.push({ event, ...fields }),
  warn: (event, fields) => void logs.push({ event, ...fields }),
  error: (event, fields) => void logs.push({ event, ...fields }),
  child: () => log,
};
const reporter = { capture: (_e: unknown, ctx?: Record<string, unknown>) => void alerts.push(ctx ?? {}), message: () => {} };

/** Waiting for the next wallet call: tests await the call itself, never poll on a timer for its effects. */
let callWaiters: Array<() => void> = [];
const nextCall = (): Promise<void> => new Promise((r) => callWaiters.push(r));

const wallet = (): WalletProvider => ({
  ...inner,
  transfer: (i) => {
    calls += 1;
    const out = transferImpl(i);
    for (const called of callWaiters.splice(0)) called();
    return out;
  },
});

async function config(kind: string, version: number, value: unknown, from = "1970-01-01") {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, ${from}, 'seed', 'test')`;
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  store = memoryStore();
  chain = createFakeChain({ store });
  inner = createFakeWallet({ store, chain });
  notifier = createFakeNotifier();
  calls = 0;
  callWaiters = [];
  transferImpl = (i) => inner.transfer(i);
  logs = [];
  alerts = [];
  await store.put("wallet-account-base", "acct-ada", ADA_ADDR);
  await t.owner`insert into users (id, username, display_name, wallet_status) values
    (${ADA}, 'ada', '  Ada Okafor ', 'ready'), (${TUNDE}, 'tunde', 'Tunde Bakare', 'ready')`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('email', 'tunde@example.com', ${TUNDE})`;
  await t.uow.run(async (r) => {
    await r.accounts.insertWallet({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", addresses: [{ chain: "base", address: ADA_ADDR }], now: NOW });
    await r.accounts.insertWallet({ userId: TUNDE, provider: "fake", providerAccountId: "acct-tunde", addresses: [{ chain: "base", address: TUNDE_ADDR }], now: NOW });
    for (const [u, acct] of [[ADA, "acct-ada"], [TUNDE, "acct-tunde"]] as const) {
      await r.ledger.ensureAccount(holder("fake", acct, "USDC"), "holder");
      await r.ledger.ensureAccount(userAvailable(u), "user_available");
      await r.ledger.ensureAccount(userReserved(u), "user_reserved");
    }
    await r.ledger.post(
      depositEntry({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", asset: "USDC", chain: "base", txHash: `0x${"a".repeat(64)}`, logIndex: 0, amount: parseUsd("500") }),
    );
  });
  await config("fee_schedule", 1, { cashoutFeeBps: 80 });
  await config("limit_tiers", 1, LIMITS);
  await config("risk_settings", 1, RISK);
  await config("feature_flags", 1, FLAGS);
});

const sendDeps = (over: Partial<SendTransferDeps> = {}): SendTransferDeps => ({ uow: t.uow, clock, log, reporter, random, wallet: wallet(), observer: chain, ...over });
const resolveDeps = (over: Partial<SendTransferDeps> = {}) => sendDeps(over);
const depositDeps = (over: Partial<DepositDeps> = {}): DepositDeps => ({
  uow: t.uow,
  clock,
  observer: chain,
  random,
  payable: [{ chain: "base", asset: "USDC" }],
  log,
  reporter,
  ...over,
});
const poll = (over: Partial<SendTransferDeps> = {}, cursors = new Map<string, TransferCursor>()) => resolveTransfers(resolveDeps(over), { limit: 10, cursors });
const hint = (txHash: string) => handleDepositHint(depositDeps(), { chain: "base", txHash, firstSeenAt: clock.now() });

async function codeFor(subjectId: string, purpose: "send" | "withdraw" | "add_withdraw_address" = "send"): Promise<string> {
  const sent = await requestStepUp({ uow: t.uow, clock, notifier, pepper: "test-pepper", random }, { userId: ADA, purpose, subjectId });
  if (sent.kind !== "ok") throw new Error("step-up request failed");
  const code = await notifier.lastCode("ada@example.com");
  if (!code) throw new Error("no code");
  return code;
}

/** Quote and confirm a send from Ada to Tunde, as the app does. */
async function confirmSend(amount: string, i: { note?: string; linkId?: string } = {}): Promise<TransferRecord> {
  const d = { uow: t.uow, clock, wallet: inner, pepper: "test-pepper", random, screening: createFakeScreening({ store }) };
  const q = await quoteSend(d, ADA, { username: "tunde", amount: parseUsd(amount), ...i });
  if (q.kind !== "ok") throw new Error(`quote failed: ${JSON.stringify(q)}`);
  const c = await confirmTransfer(d, ADA, { quoteId: q.value.quoteId, code: await codeFor(q.value.quoteId) });
  if (c.kind !== "ok") throw new Error(`confirm failed: ${JSON.stringify(c)}`);
  return get(c.value.transferId);
}

async function get(id: string): Promise<TransferRecord> {
  const x = await t.uow.run((r) => r.transfers.get(id));
  if (!x) throw new Error(`no transfer ${id}`);
  return x;
}
const bal = (key: string) => t.uow.run((r) => r.ledger.balance(key));
const available = (u: string) => bal(userAvailable(u));
const reserved = (u: string) => bal(userReserved(u));
const one = async <T>(q: Promise<T[]>): Promise<T | undefined> => (await q)[0];
const depositOf = (transferId: string) => t.owner<{ id: string; transfer_id: string | null }[]>`select id, transfer_id from deposits where user_id = ${TUNDE}`.then((rows) => ({ rows, transferId }));
const receipts = () =>
  t.owner<{ serial: string; payer_name: string | null; link_id: string | null; intent_id: string | null; transfer_id: string | null }[]>`
    select serial, payer_name, link_id, intent_id, transfer_id from receipts where user_id = ${TUNDE} order by created_at, serial`;
const notices = () => t.owner<{ payload: Record<string, unknown> }[]>`select payload from outbox where topic = 'notify.payment_received' order by created_at, id`.then((rows) => rows.map((x) => x.payload));
const sendReceipt = (tr: TransferRecord, linkId: string | null = null) => ({ serial: tr.serial, payer_name: "Ada Okafor", link_id: linkId, intent_id: null, transfer_id: tr.id });
const tundeCredits = () => t.owner<{ n: number }[]>`select count(*)::int as n from journal_entries where kind = 'deposit' and idempotency_key not like ${`deposit:base:0x${"a".repeat(64)}%`}`;
const sentTx = async (): Promise<string> => {
  const [row] = await t.owner<{ tx_hash: string }[]>`select tx_hash from transfers where tx_hash is not null`;
  if (!row) throw new Error("no tx hash");
  return row.tx_hash;
};

/** A transaction that moves `amount` from Ada's address to Tunde's (plus other logs), confirmed. */
async function chainTx(amount: Usd, extra: Array<{ to: string; amount: Usd; from?: string }> = [], from = ADA_ADDR): Promise<ObservedTransfer> {
  const txHash = `0x${randomBytes(32).toString("hex")}`;
  const p = await chain.emit({ to: TUNDE_ADDR, amount, txHash, from });
  for (const [k, e] of extra.entries()) await chain.emit({ to: e.to, amount: e.amount, txHash, logIndex: k + 1, blockNumber: p.blockNumber, from: e.from ?? ADA_ADDR });
  await chain.confirm(txHash, 12);
  return p;
}

/** The fake chain as a plain ChainObserver (spreading the class instance would drop its methods). */
const observerOf = () => ({
  head: (c: "base") => chain.head(c),
  transfersInTx: (c: "base", h: string) => chain.transfersInTx(c, h),
  txReceipt: (c: "base", h: string) => chain.txReceipt(c, h),
  transfersTo: (c: "base", a: string[], f: bigint) => chain.transfersTo(c, a, f),
  tokenBalances: (c: "base", a: string[], b: bigint) => chain.tokenBalances(c, a, b),
});

/** The fake chain read at most 10 000 blocks per scan, recording where each scan started. */
const windowedObserver = () => {
  const starts: bigint[] = [];
  const observer = {
    head: (c: "base") => chain.head(c),
    transfersInTx: (c: "base", h: string) => chain.transfersInTx(c, h),
    txReceipt: (c: "base", h: string) => chain.txReceipt(c, h),
    tokenBalances: (c: "base", a: string[], b: bigint) => chain.tokenBalances(c, a, b),
    transfersTo: async (c: "base", a: string[], from: bigint) => {
      starts.push(from);
      const r = await chain.transfersTo(c, a, from);
      if (r.kind !== "ok") return r;
      const to = from + 9_999n < r.value.scannedTo ? from + 9_999n : r.value.scannedTo;
      return { kind: "ok" as const, value: { transfers: r.value.transfers.filter((x) => x.blockNumber <= to), scannedTo: to } };
    },
  };
  return { observer, starts };
};

/** A wallet call that never answers: the job died mid-call (the fake has moved the money if `move`). */
const hang = (move: boolean): WalletProvider["transfer"] => async (i) => {
  if (move) await inner.transfer({ ...i, amount: i.amount });
  return new Promise(() => {});
};

describe("sendTransfer: the one wallet call", () => {
  it("sends from the sender's account to to_address, and completes with the measured fee", async () => {
    const tr = await confirmSend("50");
    expect(await sendTransfer(sendDeps(), tr.id)).toEqual({ do: "done" });
    const sent = await get(tr.id);
    expect(sent.state).toBe("sent");
    expect(sent.fromBlock).toBe(0n);
    expect(sent.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(sent.providerRef).toMatch(/^fake-transfer-/);
    expect(await poll()).toBe(true);
    const done = await get(tr.id);
    expect(done.state).toBe("completed");
    expect(done.actualFeeUsd).toBe(FEE);
    // Charged min(0.06, 0.10): 0.04 of the buffer comes back.
    expect(await available(ADA)).toBe(parseUsd("500") - parseUsd("50") - FEE);
    expect(await reserved(ADA)).toBe(0n);
    expect(await bal(holder("fake", "acct-ada", "USDC"))).toBe(parseUsd("500") - parseUsd("50") - FEE);
    expect(alerts).toEqual([]); // nothing absorbed: no alert
    expect(done.reviewFlaggedAt).toBeNull();
  });

  it("a stale sending transfer is never sent twice", async () => {
    const tr = await confirmSend("50");
    transferImpl = hang(true);
    const called = nextCall();
    void sendTransfer(sendDeps(), tr.id); // dies mid-call
    await called;
    // `sending` is committed before the wallet is called (D4).
    expect((await get(tr.id)).state).toBe("sending");
    expect(calls).toBe(1);
    // Redelivered jobs and racing jobs never call the wallet again.
    transferImpl = (i) => inner.transfer(i);
    expect(await Promise.all([sendTransfer(sendDeps(), tr.id), sendTransfer(sendDeps(), tr.id)])).toEqual([{ do: "done" }, { do: "done" }]);
    // Not stale yet: left alone.
    await poll();
    expect((await get(tr.id)).state).toBe("sending");
    clock.advance(121_000);
    await poll();
    // stale → send_unknown → chain evidence → sent → measured fee → completed, in one pass.
    expect((await get(tr.id)).state).toBe("completed");
    expect(await sendTransfer(sendDeps(), tr.id)).toEqual({ do: "done" });
    expect(calls).toBe(1);
    const events = await t.owner<{ to_state: string }[]>`select to_state from transfer_events where transfer_id = ${tr.id}`;
    expect(events.map((e) => e.to_state).sort()).toEqual(["completed", "reserved", "send_unknown", "sending", "sent"]);
  });

  it("a transfer flagged by the dead handler is never sent", async () => {
    const tr = await confirmSend("50");
    await sendTransferDead(sendDeps(), tr.id);
    expect(await sendTransfer(sendDeps(), tr.id)).toEqual({ do: "done" });
    expect(calls).toBe(0);
    expect((await get(tr.id)).state).toBe("reserved");
  });

  it("an abandoned job flagged by the dead handler mid-run never calls the wallet", async () => {
    const tr = await confirmSend("50");
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    let reading!: () => void;
    const isReading = new Promise<void>((res) => (reading = res));
    const slowHead = { ...observerOf(), head: async (c: "base") => (reading(), await held, chain.head(c)) };
    const job = sendTransfer(sendDeps({ observer: slowHead }), tr.id); // timed out and abandoned, still running
    await isReading;
    await sendTransferDead(sendDeps(), tr.id); // the runner dead-lettered it: a person owns it now
    release();
    expect(await job).toEqual({ do: "done" });
    expect(calls).toBe(0);
    const x = await get(tr.id);
    expect(x.state).toBe("reserved");
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }]);
  });

  it("two jobs for one transfer at once: exactly one calls the wallet", async () => {
    const tr = await confirmSend("50");
    await Promise.all(Array.from({ length: 5 }, () => sendTransfer(sendDeps(), tr.id)));
    expect(calls).toBe(1);
    expect((await get(tr.id)).state).toBe("sent");
  });

  it("a rejected transfer fails and releases the whole reserve", async () => {
    const tr = await confirmSend("50");
    transferImpl = async () => ({ kind: "rejected", code: "INSUFFICIENT_FUNDS", message: "x" });
    await sendTransfer(sendDeps(), tr.id);
    const f = await get(tr.id);
    expect(f.state).toBe("failed");
    expect(f.failureReason).toBe("transfer_rejected:INSUFFICIENT_FUNDS");
    expect(await available(ADA)).toBe(parseUsd("500"));
    expect(await reserved(ADA)).toBe(0n);
  });

  it("a wallet call that throws is unknown, never a release", async () => {
    const tr = await confirmSend("50");
    transferImpl = async () => {
      throw new Error("socket hang up");
    };
    await sendTransfer(sendDeps(), tr.id);
    expect((await get(tr.id)).state).toBe("send_unknown");
    expect(await reserved(ADA)).toBe((parseUsd("50") + BUFFER));
  });

  it("paused defers the send job and still resolves sent transfers", async () => {
    const a = await confirmSend("20");
    await sendTransfer(sendDeps(), a.id);
    expect((await get(a.id)).state).toBe("sent");
    const b = await confirmSend("30");
    await config("feature_flags", 2, { ...FLAGS, sendsPaused: true }, clock.now().toISOString());
    expect(await sendTransfer(sendDeps(), b.id)).toEqual({ do: "defer", ms: 60_000 });
    expect(calls).toBe(1);
    expect((await get(b.id)).state).toBe("reserved");
    await poll();
    expect((await get(a.id)).state).toBe("completed");
  });

  it("a dead send job still reserved alerts a person once and holds the reserve; sending is left alone", async () => {
    const tr = await confirmSend("50");
    await sendTransferDead(sendDeps(), tr.id);
    await sendTransferDead(sendDeps(), tr.id);
    const x = await get(tr.id);
    expect(x.state).toBe("reserved");
    expect(x.reviewFlaggedAt).toEqual(NOW);
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }]);
    expect(await reserved(ADA)).toBe((parseUsd("50") + BUFFER));

    const s = await confirmSend("20");
    transferImpl = hang(false);
    const called = nextCall();
    void sendTransfer(sendDeps(), s.id);
    await called;
    expect((await get(s.id)).state).toBe("sending");
    await sendTransferDead(sendDeps(), s.id);
    expect((await get(s.id)).reviewFlaggedAt).toBeNull();
    expect(alerts).toHaveLength(1);
  });
});

const sentNotices = () => t.owner<{ key: string; payload: unknown }[]>`select key, payload from outbox where topic = 'notify.payment_sent' order by created_at, id`;

describe("the sender's copy of a send", () => {
  it("a send queues payment_sent only once it has arrived", async () => {
    const tr = await confirmSend("50");
    expect(await sentNotices()).toEqual([]);
    await sendTransfer(sendDeps(), tr.id);
    expect((await get(tr.id)).state).toBe("sent");
    expect(await sentNotices()).toEqual([]);
    await poll();
    await poll();
    expect((await get(tr.id)).state).toBe("completed");
    expect(await sentNotices()).toEqual([{ key: tr.id, payload: { transferId: tr.id } }]);
  });
});

describe("the receive threshold (D8)", () => {
  it("a confirmed send linked to its deposit opens no case, even over the threshold", async () => {
    await t.uow.run((r) =>
      r.ledger.post(depositEntry({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", asset: "USDC", chain: "base", txHash: `0x${"b".repeat(64)}`, logIndex: 0, amount: parseUsd("1500") })),
    );
    const tr = await confirmSend("1500");
    await sendTransfer(sendDeps(), tr.id);
    await poll();
    const done = await get(tr.id);
    expect(done.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await hint(done.txHash ?? "")).toBe("credited");
    expect((await depositOf(tr.id)).rows.map((d) => d.transfer_id)).toEqual([tr.id]);
    expect(await available(TUNDE)).toBe(parseUsd("1500"));
    expect(await t.owner`select 1 from compliance_cases`).toHaveLength(0);
  });
});

describe("resolveTransfers: unknowns from the chain alone (D5)", () => {
  it("send_unknown with a matching chain transfer resolves to sent and completes with the measured fee", async () => {
    const tr = await confirmSend("50.77"); // the fake moves the money and answers unknown
    await sendTransfer(sendDeps(), tr.id);
    expect((await get(tr.id)).state).toBe("send_unknown");
    await poll();
    const done = await get(tr.id);
    expect(done.state).toBe("completed");
    expect(done.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(done.actualFeeUsd).toBe(FEE);
    expect(await available(ADA)).toBe(parseUsd("500") - parseUsd("50.77") - FEE);
    expect(await reserved(ADA)).toBe(0n);
    // The recipient is credited by the deposit, once, and it links to the send.
    expect(await hint(done.txHash ?? "")).toBe("credited");
    expect(await available(TUNDE)).toBe(parseUsd("50.77"));
    expect((await depositOf(tr.id)).rows.map((d) => d.transfer_id)).toEqual([tr.id]);
  });

  it("send_unknown with a same-amount transfer from someone else is not evidence", async () => {
    const tr = await confirmSend("50.78"); // unknown, and nothing moved
    await sendTransfer(sendDeps(), tr.id);
    await chainTx(parseUsd("50.78"), [], STRANGER);
    await chainTx(parseUsd("50.79")); // from Ada, but not the amount
    await chain.emit({ to: STRANGER, amount: parseUsd("50.78"), from: ADA_ADDR }); // the amount, elsewhere
    await poll();
    expect((await get(tr.id)).state).toBe("send_unknown");
    clock.advance(86_401_000);
    await poll();
    expect((await get(tr.id)).state).toBe("send_unseen");
  });

  it("send_unknown past the window with no evidence goes to review with the reserve held", async () => {
    const tr = await confirmSend("50.78");
    await sendTransfer(sendDeps(), tr.id);
    await poll();
    clock.advance(86_399_000);
    await poll();
    expect((await get(tr.id)).state).toBe("send_unknown");
    clock.advance(2_000);
    await poll();
    await poll();
    const x = await get(tr.id);
    expect(x.state).toBe("send_unseen");
    expect(await reserved(ADA)).toBe((parseUsd("50.78") + BUFFER));
    expect(await available(ADA)).toBe(parseUsd("500") - parseUsd("50.78") - BUFFER);
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }]); // once
    expect(x.reviewFlaggedAt).not.toBeNull();
  });

  it("a send_unknown whose evidence is still confirming waits, even past the window", async () => {
    const tr = await confirmSend("50.78");
    await sendTransfer(sendDeps(), tr.id);
    await chain.emit({ to: TUNDE_ADDR, amount: parseUsd("50.78"), from: ADA_ADDR }); // 1 confirmation
    clock.advance(86_401_000);
    await poll();
    expect((await get(tr.id)).state).toBe("send_unknown");
  });

  it("late evidence on a send_unseen review moves it to sent", async () => {
    const tr = await confirmSend("50.78");
    await sendTransfer(sendDeps(), tr.id);
    clock.advance(86_401_000);
    await poll();
    expect((await get(tr.id)).state).toBe("send_unseen");
    clock.advance(3 * 86_400_000);
    await chainTx(parseUsd("50.78"), [{ to: FAKE_FEE_SINK, amount: FEE }]);
    await poll();
    const x = await get(tr.id);
    expect(x.state).toBe("completed");
    expect(x.reviewFlaggedAt).toBeNull(); // out of review: a later contradiction alerts again
    expect(await available(ADA)).toBe(parseUsd("500") - parseUsd("50.78") - FEE);
    expect(alerts).toHaveLength(1);
  });

  it("a send_unseen is no longer scanned after 7 days", async () => {
    const tr = await confirmSend("50.78");
    await sendTransfer(sendDeps(), tr.id);
    clock.advance(86_401_000);
    await poll();
    clock.advance(7 * 86_400_000 + 1_000);
    await chainTx(parseUsd("50.78"));
    await poll();
    expect((await get(tr.id)).state).toBe("send_unseen");
  });

  it("evidence already claimed by another transfer is not reused", async () => {
    const a = await confirmSend("50.78");
    const b = await confirmSend("50.78");
    await sendTransfer(sendDeps(), a.id);
    await sendTransfer(sendDeps(), b.id);
    await chainTx(parseUsd("50.78")); // one transfer's worth of evidence, no fee
    await poll();
    await poll();
    const states = [(await get(a.id)).state, (await get(b.id)).state].sort();
    expect(states).toEqual(["completed", "send_unknown"]);
    // The completed one paid no fee: its whole buffer came back (Review Focus 4).
    const done = (await get(a.id)).state === "completed" ? await get(a.id) : await get(b.id);
    expect(done.actualFeeUsd).toBe(0n);
    expect(await reserved(ADA)).toBe((parseUsd("50.78") + BUFFER));
    // A second piece of evidence resolves the other.
    await chainTx(parseUsd("50.78"));
    await poll();
    await poll();
    expect([(await get(a.id)).state, (await get(b.id)).state]).toEqual(["completed", "completed"]);
    expect((await get(a.id)).txHash).not.toBe((await get(b.id)).txHash);
  });

  it("evidence before from_block is not this transfer's", async () => {
    await chainTx(parseUsd("50.78")); // an earlier, identical send's transaction
    const tr = await confirmSend("50.78");
    await sendTransfer(sendDeps(), tr.id);
    expect((await get(tr.id)).fromBlock).toBe(12n);
    await poll();
    expect((await get(tr.id)).state).toBe("send_unknown");
  });

  it("send_unseen then a late ok answer goes to needs_review without crashing", async () => {
    const tr = await confirmSend("50");
    let answer!: (v: Awaited<ReturnType<WalletProvider["transfer"]>>) => void;
    transferImpl = () => new Promise((res) => (answer = res));
    const called = nextCall();
    const job = sendTransfer(sendDeps(), tr.id);
    await called;
    expect(calls).toBe(1);
    clock.advance(121_000);
    await poll(); // stale → send_unknown
    clock.advance(86_400_000);
    await poll(); // → send_unseen
    expect((await get(tr.id)).state).toBe("send_unseen");
    answer({ kind: "ok", value: { providerRef: "late", txHash: `0x${"9".repeat(64)}`, feeUsd: null } });
    expect(await job).toEqual({ do: "done" });
    const x = await get(tr.id);
    expect(x.state).toBe("needs_review");
    expect(x.txHash).toBeNull(); // a person decides; the event keeps the reported hash
    expect(await reserved(ADA)).toBe((parseUsd("50") + BUFFER));
    // Raised in send_unseen, and again on entering needs_review: that is a different thing for the person to decide.
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }, { transferId: tr.id, serial: tr.serial }]);
    expect(logs.filter((l) => l.event === "transfer.needs_review")).toHaveLength(2);
    await poll();
    expect((await get(tr.id)).state).toBe("needs_review");
  });

  it("principal missing from the tx goes to review", async () => {
    const tr = await confirmSend("50");
    const other = await chainTx(parseUsd("12"), [], STRANGER); // a real, confirmed tx without the principal
    transferImpl = async () => ({ kind: "ok", value: { providerRef: "x", txHash: other.txHash, feeUsd: null } });
    await sendTransfer(sendDeps(), tr.id);
    expect((await get(tr.id)).state).toBe("sent");
    await poll();
    await poll();
    const x = await get(tr.id);
    expect(x.state).toBe("needs_review");
    expect(x.completedAt).toBeNull();
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }]);
    const kinds = await t.owner<{ kind: string }[]>`select kind from journal_entries where idempotency_key like ${`transfer:${tr.id}:%`} order by kind`;
    expect(kinds.map((k) => k.kind)).toEqual(["transfer_reserve", "transfer_sent"]);
  });

  it("a reverted send tx goes to review", async () => {
    const tr = await confirmSend("50");
    transferImpl = async () => {
      const r = await chain.emitReverted();
      return { kind: "ok", value: { providerRef: "x", txHash: r.txHash, feeUsd: null } };
    };
    await sendTransfer(sendDeps(), tr.id);
    expect((await get(tr.id)).state).toBe("sent");
    await poll();
    expect((await get(tr.id)).state).toBe("sent"); // 1 confirmation: wait
    const head = await chain.head("base");
    if (head.kind !== "ok") throw new Error("no head");
    await chain.setHead(head.value + 11n);
    await poll();
    const x = await get(tr.id);
    expect(x.state).toBe("needs_review");
    expect(x.completedAt).toBeNull();
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }]);
  });

  it("a sent tx never found alerts once", async () => {
    const tr = await confirmSend("50");
    transferImpl = async () => ({ kind: "ok", value: { providerRef: "x", txHash: `0x${randomBytes(32).toString("hex")}`, feeUsd: null } });
    await sendTransfer(sendDeps(), tr.id);
    await poll();
    clock.advance(86_399_000);
    await poll();
    expect(alerts).toEqual([]);
    clock.advance(2_000);
    await poll();
    await poll();
    const x = await get(tr.id);
    expect(x.state).toBe("sent"); // no state change: a person decides
    expect(x.reviewFlaggedAt).not.toBeNull();
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }]);
  });

  it("a sent tx flagged as not found that then shows without the principal alerts again as it enters needs_review", async () => {
    const tr = await confirmSend("50");
    const hash = `0x${randomBytes(32).toString("hex")}`;
    transferImpl = async () => ({ kind: "ok", value: { providerRef: "x", txHash: hash, feeUsd: null } });
    await sendTransfer(sendDeps(), tr.id);
    clock.advance(86_401_000);
    await poll();
    expect((await get(tr.id)).reviewFlaggedAt).not.toBeNull();
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }]); // sent_tx_not_found
    // The hash turns up, confirmed, carrying someone else's transfer and not the principal.
    await chain.emit({ to: TUNDE_ADDR, amount: parseUsd("12"), txHash: hash, from: STRANGER });
    await chain.confirm(hash, 12);
    await poll();
    const x = await get(tr.id);
    expect(x.state).toBe("needs_review");
    expect(x.reviewFlaggedAt).toEqual(clock.now());
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }, { transferId: tr.id, serial: tr.serial }]);
    const kinds = await t.owner<{ kind: string }[]>`select kind from journal_entries where idempotency_key like ${`transfer:${tr.id}:%`} order by kind`;
    expect(kinds.map((k) => k.kind)).toEqual(["transfer_reserve", "transfer_sent"]);
  });

  it("evidence found in a pass whose apply fails is found again on the next pass (the cursor never passes it)", async () => {
    const tr = await confirmSend("50.77"); // the money moves; the wallet answers unknown
    await sendTransfer(sendDeps(), tr.id);
    const fromBlock = (await get(tr.id)).fromBlock ?? 0n;
    expect((await get(tr.id)).state).toBe("send_unknown");
    await chain.setHead(fromBlock + 250_000n); // the evidence is in the first chunk; the pass reads five
    const windowed = windowedObserver();
    let failures = 1;
    const flaky: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) =>
          fn({
            ...r,
            transfers: {
              ...r.transfers,
              advance: async (...a: Parameters<Repos["transfers"]["advance"]>) => {
                if (failures-- > 0) throw new Error("database went away");
                return r.transfers.advance(...a);
              },
            },
          } as Repos),
        ),
    };
    expect(await poll({ observer: windowed.observer, uow: flaky })).toBe(false);
    const after = await get(tr.id);
    expect(after.state).toBe("send_unknown");
    expect(after.scanCursorBlock).toBeNull(); // the first chunk held the evidence: no cursor was stored past it
    await poll({ observer: windowed.observer });
    expect(["sent", "completed"]).toContain((await get(tr.id)).state);
    expect(await reserved(ADA)).toBeLessThanOrEqual(parseUsd("0.10")); // the principal left the reserve once
  });

  it("a chain read failure makes the pass report failure, with a warning that carries only the id and serial", async () => {
    const tr = await confirmSend("50");
    await sendTransfer(sendDeps(), tr.id);
    expect((await get(tr.id)).state).toBe("sent");
    const down = { ...observerOf(), txReceipt: async () => ({ kind: "unknown" as const, evidence: "rpc down" }) };
    expect(await poll({ observer: down })).toBe(false);
    expect((await get(tr.id)).state).toBe("sent");
    expect(logs).toContainEqual({ event: "transfer.complete", transferId: tr.id, serial: tr.serial, outcome: "chain_unreadable" });
    expect(await poll()).toBe(true);
    expect((await get(tr.id)).state).toBe("completed");
  });

  it("the evidence scan resumes from its cursor, with an overlap, and declares absence only at head", async () => {
    const tr = await confirmSend("50.78"); // unknown, nothing moved
    await sendTransfer(sendDeps(), tr.id);
    const fromBlock = (await get(tr.id)).fromBlock ?? 0n;
    await chain.setHead(fromBlock + 250_000n); // far more than one pass reads
    const { observer: windowed, starts } = windowedObserver();
    clock.advance(86_401_000); // past the window: only a scan at head may conclude absence
    await poll({ observer: windowed });
    const first = await get(tr.id);
    expect(first.state).toBe("send_unknown");
    expect(starts[0]).toBe(fromBlock);
    const cursor = first.scanCursorBlock;
    expect(cursor).not.toBeNull();
    expect(cursor ?? 0n).toBeLessThan(fromBlock + 250_000n);
    starts.length = 0;
    await poll({ observer: windowed });
    expect(starts[0]).toBe((cursor ?? 0n) - 12n);
    for (let i = 0; i < 10 && (await get(tr.id)).state === "send_unknown"; i++) await poll({ observer: windowed });
    expect((await get(tr.id)).state).toBe("send_unseen");
    expect((await get(tr.id)).unseenAt).toEqual(clock.now());
  });

  it("a fee above the buffer is absorbed by Settle", async () => {
    const tr = await confirmSend("50");
    transferImpl = async () => {
      const p = await chainTx(parseUsd("50"), [{ to: FAKE_FEE_SINK, amount: parseUsd("0.25") }, { to: STRANGER, amount: parseUsd("1"), from: STRANGER }]);
      return { kind: "ok", value: { providerRef: "x", txHash: p.txHash, feeUsd: null } };
    };
    await sendTransfer(sendDeps(), tr.id);
    await poll();
    const x = await get(tr.id);
    expect(x.state).toBe("completed");
    expect(x.actualFeeUsd).toBe(parseUsd("0.25")); // only transfers out of the sender's address count
    expect(await available(ADA)).toBe(parseUsd("500") - parseUsd("50") - BUFFER);
    expect(await bal(settleNetworkCosts())).toBe(parseUsd("0.15"));
    expect(await bal(holder("fake", "acct-ada", "USDC"))).toBe(parseUsd("500") - parseUsd("50.25"));
    // Watched: an error line and one ops alert, with the id and serial only. A small excess raises no review.
    expect(logs.filter((l) => l.event === "transfer.fee_absorbed")).toEqual([{ event: "transfer.fee_absorbed", transferId: tr.id, serial: tr.serial }]);
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }]);
    expect(x.reviewFlaggedAt).toBeNull();
  });

  it("a fee far above the buffer is absorbed the same way and also raised for review; the state stays completed", async () => {
    const tr = await confirmSend("50");
    transferImpl = async () => {
      const p = await chainTx(parseUsd("50"), [{ to: FAKE_FEE_SINK, amount: parseUsd("2") }]);
      return { kind: "ok", value: { providerRef: "x", txHash: p.txHash, feeUsd: null } };
    };
    await sendTransfer(sendDeps(), tr.id);
    await poll();
    const x = await get(tr.id);
    expect(x.state).toBe("completed");
    expect(x.actualFeeUsd).toBe(parseUsd("2"));
    expect(x.reviewFlaggedAt).toEqual(clock.now()); // excess 1.90 > max(10 x 0.10, 1.00)
    // The ledger is exactly the absorbed-fee posting: the user pays the buffer, Settle the rest.
    expect(await available(ADA)).toBe(parseUsd("500") - parseUsd("50") - BUFFER);
    expect(await reserved(ADA)).toBe(0n);
    expect(await bal(settleNetworkCosts())).toBe(parseUsd("1.90"));
    expect(await bal(holder("fake", "acct-ada", "USDC"))).toBe(parseUsd("500") - parseUsd("52"));
    expect(alerts).toEqual([{ transferId: tr.id, serial: tr.serial }, { transferId: tr.id, serial: tr.serial }]);
    expect(logs.filter((l) => l.event === "transfer.fee_absorbed" || l.event === "transfer.needs_review").map((l) => l.event)).toEqual(["transfer.fee_absorbed", "transfer.needs_review"]);
    await poll();
    expect(alerts).toHaveLength(2); // once
  });

  it("one transfer's failure never aborts the page", async () => {
    const a = await confirmSend("50.77");
    const b = await confirmSend("40.77");
    await sendTransfer(sendDeps(), a.id);
    await sendTransfer(sendDeps(), b.id);
    // a's quote vanishes from its risk lookup: its resolution throws.
    const broken: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) =>
          fn({ ...r, transfers: { ...r.transfers, getQuote: async (u, q) => (q === a.quoteId ? null : r.transfers.getQuote(u, q)) } } as Repos),
        ),
    };
    expect(await poll({ uow: broken })).toBe(false);
    expect((await get(a.id)).state).toBe("send_unknown");
    expect((await get(b.id)).state).toBe("completed");
    const err = logs.find((l) => l.event === "transfer.poll");
    expect(err).toMatchObject({ transferId: a.id, serial: a.serial, outcome: "error" });
  });

  it("the poll pages with a cursor, so unchanging transfers cannot starve the rest", async () => {
    const stuck = [await confirmSend("10.78"), await confirmSend("11.78")];
    const last = await confirmSend("10.77");
    for (const x of [...stuck, last]) await sendTransfer(sendDeps(), x.id);
    const cursors = new Map<string, TransferCursor>();
    const d = resolveDeps();
    for (let pass = 0; pass < 3; pass++) await resolveTransfers(d, { limit: 1, cursors });
    expect((await get(last.id)).state).toBe("completed");
  });
});

describe("the recipient is credited once, by the deposit (D7)", () => {
  it("a deposit seen before the send records its hash is linked, not credited twice", async () => {
    const tr = await confirmSend("50");
    // The fake confirms inside `transfer`; the deposit is observed before the job records its answer.
    transferImpl = async (i) => {
      const out = await inner.transfer(i);
      if (out.kind !== "ok" || !out.value.txHash) throw new Error("fake transfer failed");
      expect(await hint(out.value.txHash)).toBe("credited");
      // Credited, from a Settle wallet, but no receipt and no notice until the send says which send it is.
      expect(await available(TUNDE)).toBe(parseUsd("50"));
      expect(await receipts()).toEqual([]);
      expect(await notices()).toEqual([]);
      return out;
    };
    await sendTransfer(sendDeps(), tr.id);
    const txHash = await sentTx();
    expect(await hint(txHash)).toBe("credited"); // a replay changes nothing
    expect(await available(TUNDE)).toBe(parseUsd("50"));
    expect((await one(tundeCredits()))?.n).toBe(1);
    expect((await depositOf(tr.id)).rows).toEqual([{ id: expect.any(String), transfer_id: tr.id }]);
    expect(await receipts()).toEqual([sendReceipt(tr)]);
    expect(await notices()).toEqual([expect.objectContaining({ serial: tr.serial, payerName: "Ada Okafor", via: "send" })]);
    await poll();
    expect((await get(tr.id)).state).toBe("completed");
    expect(await available(TUNDE)).toBe(parseUsd("50"));
  });

  it("a send recorded before its deposit: the deposit links itself and carries the send's serial", async () => {
    await pushOn(t, TUNDE);
    const tr = await confirmSend("50", { note: "Second shooter, Saturday" });
    await sendTransfer(sendDeps(), tr.id);
    expect(await hint(await sentTx())).toBe("credited");
    expect(await available(TUNDE)).toBe(parseUsd("50"));
    expect((await depositOf(tr.id)).rows.map((d) => d.transfer_id)).toEqual([tr.id]);
    expect(await receipts()).toEqual([sendReceipt(tr)]);
    expect(await notices()).toEqual([expect.objectContaining({ userId: TUNDE, serial: tr.serial, amount: "50000000", payerName: "Ada Okafor", note: "Second shooter, Saturday", via: "send" })]);
    expect(await pushKeys(t)).toEqual([`received:${(await depositOf(tr.id)).rows[0]?.id}`]);
  });

  it("a send's receipt counts toward payments received", async () => {
    const tr = await confirmSend("50");
    await sendTransfer(sendDeps(), tr.id);
    expect(await hint(await sentTx())).toBe("credited");
    // The receipt rests on a credited deposit (the schema's composite FK), and the public count includes it.
    const rows = await t.owner<{ deposit_status: string; status: string }[]>`
      select r.deposit_status, d.status from receipts r join deposits d on d.id = r.deposit_id where r.user_id = ${TUNDE}`;
    expect(rows).toEqual([{ deposit_status: "credited", status: "credited" }]);
    expect((await getPublicProfile({ uow: t.uow }, "tunde"))?.paymentsReceived).toBe(1);
  });

  it("a deposit and its send recorded at the same moment still link exactly once", async () => {
    const tr = await confirmSend("50");
    const arrive = rendezvous(2, 1_500);
    const pausing = (r: Repos): Repos => ({
      ...r,
      deposits: { ...r.deposits, depositByTx: async (...a) => (await arrive(), r.deposits.depositByTx(...a)) },
      transfers: { ...r.transfers, sentWithHash: async (...a) => (await arrive(), r.transfers.sentWithHash(...a)) },
    });
    const racing: UnitOfWork = { run: (fn) => t.uow.run((r) => fn(pausing(r))) };
    let deposit: Promise<unknown> = Promise.resolve();
    transferImpl = async (i) => {
      const out = await inner.transfer(i);
      if (out.kind === "ok" && out.value.txHash) deposit = handleDepositHint(depositDeps({ uow: racing }), { chain: "base", txHash: out.value.txHash, firstSeenAt: clock.now() });
      return out;
    };
    await sendTransfer(sendDeps({ uow: racing }), tr.id);
    await deposit;
    expect(await available(TUNDE)).toBe(parseUsd("50"));
    expect((await one(tundeCredits()))?.n).toBe(1);
    expect((await depositOf(tr.id)).rows.map((d) => d.transfer_id)).toEqual([tr.id]);
    expect(await receipts()).toEqual([sendReceipt(tr)]);
    expect(await notices()).toHaveLength(1);
  });

  it("two identical sends in flight end with each receipt carrying its own send's serial and note", async () => {
    const a = await confirmSend("50", { note: "Deposit" });
    const b = await confirmSend("50", { note: "Balance" });
    // Both deposits land before either send records its answer; then each send links its own.
    const answers: Array<() => void> = [];
    // Both jobs held before their answers: a barrier, not a timer, however long their transactions take.
    let bothIn!: () => void;
    const bothArrived = new Promise<void>((r) => (bothIn = r));
    transferImpl = async (i) => {
      const out = await inner.transfer(i);
      if (out.kind === "ok" && out.value.txHash) await hint(out.value.txHash);
      await new Promise<void>((res) => {
        answers.push(res);
        if (answers.length === 2) bothIn();
      });
      return out;
    };
    const jobs = [sendTransfer(sendDeps(), a.id), sendTransfer(sendDeps(), b.id)];
    try {
      await bothArrived;
      expect(await receipts()).toEqual([]);
      for (const go of [...answers].reverse()) go();
      await Promise.all(jobs);
    } finally {
      // Never leave a job alive into the next test (its writes would land after the truncate).
      for (const go of answers) go();
      await Promise.allSettled(jobs);
    }
    const got = await receipts();
    expect(got).toHaveLength(2);
    expect(new Set(got.map((x) => `${x.serial}:${x.transfer_id}`))).toEqual(new Set([`${a.serial}:${a.id}`, `${b.serial}:${b.id}`]));
    const byTransfer = new Map(
      (await t.owner<{ transfer_id: string; id: string }[]>`select transfer_id, id from deposits where user_id = ${TUNDE}`).map((d) => [d.transfer_id, d.id]),
    );
    const notes = new Map((await notices()).map((n) => [n["serial"], n["note"]]));
    expect(notes).toEqual(new Map([[a.serial, "Deposit"], [b.serial, "Balance"]]));
    expect(byTransfer.size).toBe(2);
  });

  it("a send never matches a payer intent", async () => {
    const intent = await createIntent({ uow: t.uow, clock, payable: [{ chain: "base", asset: "USDC" }] }, { username: "tunde", payerName: "Hans", amount: parseUsd("50") });
    if (intent.kind !== "ok") throw new Error("intent failed");
    // Recorded first, then the deposit.
    const a = await confirmSend("50");
    await sendTransfer(sendDeps(), a.id);
    expect(await hint(await sentTx())).toBe("credited");
    // And the deposit first, before the send knows its hash.
    const b = await confirmSend("50");
    transferImpl = async (i) => {
      const out = await inner.transfer(i);
      if (out.kind === "ok" && out.value.txHash) await hint(out.value.txHash);
      return out;
    };
    await sendTransfer(sendDeps(), b.id);
    const [row] = await t.owner<{ status: string }[]>`select status from payer_intents where id = ${intent.value.intentId}`;
    expect(row?.status).toBe("open");
    expect((await receipts()).every((x) => x.intent_id === null)).toBe(true);
    expect(await available(TUNDE)).toBe(parseUsd("100"));
  });

  it("a send for a request marks the link paid", async () => {
    const link = await createLink({ uow: t.uow, clock, random }, TUNDE, { amount: parseUsd("50"), note: "Logo" });
    if (link.kind !== "ok") throw new Error("link failed");
    const tr = await confirmSend("50", { linkId: link.value.linkId });
    await sendTransfer(sendDeps(), tr.id);
    expect(await hint(await sentTx())).toBe("credited");
    const [l] = await t.owner<{ status: string }[]>`select status from payment_links where id = ${link.value.linkId}`;
    expect(l?.status).toBe("paid");
    expect(await receipts()).toEqual([sendReceipt(tr, link.value.linkId)]);
  });

  it("a request paid by a send whose deposit landed first is marked paid when the send links it", async () => {
    const link = await createLink({ uow: t.uow, clock, random }, TUNDE, { amount: parseUsd("50") });
    if (link.kind !== "ok") throw new Error("link failed");
    const tr = await confirmSend("50", { linkId: link.value.linkId });
    transferImpl = async (i) => {
      const out = await inner.transfer(i);
      if (out.kind === "ok" && out.value.txHash) await hint(out.value.txHash);
      return out;
    };
    await sendTransfer(sendDeps(), tr.id);
    const [l] = await t.owner<{ status: string }[]>`select status from payment_links where id = ${link.value.linkId}`;
    expect(l?.status).toBe("paid");
    expect(await receipts()).toEqual([sendReceipt(tr, link.value.linkId)]);
  });

  it("a send's deposit recorded first is never taken as a cash-out refund", async () => {
    // Tunde has a cash-out at the provider, the same size as the send.
    const payoutId = await seedFundedPayout(TUNDE, "acct-tunde", parseUsd("50"));
    const tr = await confirmSend("50");
    let hinted!: () => void;
    const depositRecorded = new Promise<void>((r) => (hinted = r));
    transferImpl = async (i) => {
      const out = await inner.transfer(i);
      try {
        if (out.kind === "ok" && out.value.txHash) await hint(out.value.txHash);
      } finally {
        hinted();
      }
      return new Promise(() => {}); // the send never records its hash: the deposit stays unlinked
    };
    void sendTransfer(sendDeps(), tr.id);
    await depositRecorded;
    expect((await depositOf(tr.id)).rows.length).toBe(1);
    // The cash-out fails and comes back: an earlier, unlinked deposit of its size would be taken as its refund.
    const moved = await t.uow.run(async (r) => {
      const p = await r.payouts.get(payoutId);
      if (!p) throw new Error("no payout");
      return applyTransition(r, p, { t: "status", status: "failed" }, { now: clock.now(), alerts: [] });
    });
    expect(moved.next).toBe("returning");
    const [d] = await t.owner<{ payout_id: string | null; from_settle: boolean }[]>`select payout_id, from_settle from deposits where user_id = ${TUNDE}`;
    expect(d).toEqual({ payout_id: null, from_settle: true });
  });

  it("an unexplained Settle-origin deposit gets a receipt and a review alert", async () => {
    await pushOn(t, TUNDE);
    // Money from Ada's wallet that no send accounts for.
    const p = await chainTx(parseUsd("7"));
    expect(await hint(p.txHash)).toBe("credited");
    expect(await available(TUNDE)).toBe(parseUsd("7"));
    expect(await receipts()).toEqual([]);
    await poll();
    await poll();
    const got = await receipts();
    expect(got).toEqual([{ serial: expect.stringMatching(/^STL-/), payer_name: null, link_id: null, intent_id: null, transfer_id: null }]);
    expect(await notices()).toEqual([expect.not.objectContaining({ via: "send" })]);
    const [d] = await t.owner<{ id: string; review_flagged_at: Date | null }[]>`select id, review_flagged_at from deposits where user_id = ${TUNDE}`;
    expect(d?.review_flagged_at).toEqual(NOW);
    expect(alerts).toEqual([{ depositId: d?.id }]);
    expect(await pushKeys(t)).toEqual([`paid:${d?.id}`]);
  });

  it("a Settle-origin deposit its send could explain waits, then gets a receipt and an alert after 7 days", async () => {
    // Money from Ada's wallet lands first; then a $50 send that is stuck unknown and never sees it as its own
    // evidence (it is before the send's from_block), so nothing ever links the deposit.
    const p = await chainTx(parseUsd("50"));
    expect(await hint(p.txHash)).toBe("credited");
    const tr = await confirmSend("50.00");
    transferImpl = hang(false);
    const called = nextCall();
    void sendTransfer(sendDeps(), tr.id);
    await called;
    expect((await get(tr.id)).state).toBe("sending");
    await poll();
    expect(await receipts()).toEqual([]); // a send on its way could still explain it
    clock.advance(2 * 86_400_000);
    await poll();
    expect((await get(tr.id)).state).toBe("send_unseen");
    expect(await receipts()).toEqual([]);
    alerts.length = 0;
    clock.advance(5 * 86_400_000 + 1_000);
    await poll();
    expect(await receipts()).toEqual([expect.objectContaining({ payer_name: null, transfer_id: null })]);
    expect(alerts).toEqual([{ depositId: expect.any(String) }]);
  });
});

/** A cash-out of `amount` by `userId`, at the provider since an hour before NOW, with its reserve posted. */
async function seedFundedPayout(userId: string, acct: string, amount: Usd): Promise<string> {
  const payoutId = newId();
  const quoteId = newId();
  await t.uow.run(async (r) => {
    await r.accounts.insertBankAccount({ userId, bankCode: "058", accountNumber: "0123456789", accountName: "TUNDE", verified: true, now: NOW });
    await r.ledger.post(depositEntry({ userId, provider: "fake", providerAccountId: acct, asset: "USDC", chain: "base", txHash: `0x${"c".repeat(64)}`, logIndex: 0, amount: parseUsd("100") }));
  });
  const [bank] = await t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${userId}`;
  const v = { feeVersion: 1, riskVersion: 1, limitsVersion: 1 };
  await t.uow.run(async (r) => {
    await r.payouts.insertQuote({
      id: quoteId, userId, bankAccountId: bank?.id ?? "", amountUsd: amount, feeBps: 80, feeUsd: usd(400_000n), providerRate: "1416.74", effectiveRate: "1416.74",
      ngnGrossKobo: ngn(7_027_030n), feeNgnKobo: ngn(0n), ngnNetKobo: ngn(7_027_030n), expiresAt: NOW, providerExpiresAt: NOW, createdAt: NOW, ...v,
    });
    await r.payouts.insert({
      id: payoutId, userId, serial: "STL-PAYO-0001", quoteId, bankAccountId: bank?.id ?? "", bankLabel: "GTBank ···6789", amountUsd: amount, feeUsd: usd(400_000n),
      feeBps: 80, ngnNetKobo: ngn(7_027_030n), effectiveRate: "1416.74", fundingMode: "deposit_address", createdAt: new Date(NOW.getTime() - 3_600_000), ...v,
    });
    await r.ledger.post(payoutReserveEntry({ payoutId, userId, amount }));
  });
  await t.owner`update payouts set state = 'funded', funded_at = ${new Date(NOW.getTime() - 3_600_000)} where id = ${payoutId}`;
  return payoutId;
}

describe("withdrawals use the same job and poll, with no recipient credit", () => {
  it("a withdrawal completes with the measured fee and no recipient credit", async () => {
    const dest = "0x7777777777777777777777777777777777777777";
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await config("feature_flags", 2, { ...FLAGS, withdrawalsEnabled: true });
    const d = { uow: t.uow, clock, wallet: inner, pepper: "test-pepper", random, screening: createFakeScreening({ store }) };
    // Settings: check, code, add. Then wait out the cooling-off.
    const checked = await checkWithdrawAddress(d, ADA, { address: dest, label: "Cold" });
    if (checked.kind !== "ok") throw new Error(JSON.stringify(checked));
    const added = await addWithdrawAddress(d, ADA, { pendingId: checked.value.pendingId, code: await codeFor(checked.value.pendingId, "add_withdraw_address") });
    if (added.kind !== "ok") throw new Error(JSON.stringify(added));
    clock.advance(86_400_000);
    const q = await quoteWithdraw(d, ADA, { addressId: added.value.id, amount: parseUsd("20") });
    if (q.kind !== "ok") throw new Error(JSON.stringify(q));
    const c = await confirmTransfer(d, ADA, { quoteId: q.value.quoteId, code: await codeFor(q.value.quoteId, "withdraw") });
    if (c.kind !== "ok") throw new Error(JSON.stringify(c));
    const id = c.value.transferId;

    expect(await sendTransfer(sendDeps(), id)).toEqual({ do: "done" });
    const sent = await get(id);
    expect(sent).toMatchObject({ kind: "withdraw", state: "sent", toAddress: dest });
    const moved = await chain.transfersInTx("base", sent.txHash ?? "");
    if (moved.kind !== "ok" || moved.value === "not_found") throw new Error("no chain tx");
    expect(moved.value.find((x) => x.amount === parseUsd("20"))).toMatchObject({ from: ADA_ADDR, to: dest });

    await poll();
    const done = await get(id);
    expect(done.state).toBe("completed");
    expect(done.actualFeeUsd).toBe(FEE);
    // Charged min(0.06, 0.10); the rest of the buffer is back.
    expect(await available(ADA)).toBe(parseUsd("500") - parseUsd("20") - FEE);
    expect(await reserved(ADA)).toBe(0n);
    // Nobody on Settle was credited: no deposit, no receipt, no payment notice.
    expect(await t.owner`select 1 from deposits`).toHaveLength(0);
    expect(await t.owner`select 1 from receipts`).toHaveLength(0);
    expect(await notices()).toEqual([]);
    // a withdrawal to a crypto wallet does not queue payment_sent
    expect(await sentNotices()).toEqual([]);
    expect(await available(TUNDE)).toBe(0n);
    // No log line carries the full address.
    expect(JSON.stringify(logs)).not.toContain(dest);
  });
});

describe("cleanPayerName", () => {
  it("trims, truncates to 60 characters and skips an empty name", () => {
    expect(cleanPayerName("  Ada Okafor ")).toBe("Ada Okafor");
    expect(cleanPayerName("x".repeat(61))).toBe("x".repeat(60));
    expect(cleanPayerName(`${"y".repeat(59)} z`)).toBe("y".repeat(59));
    expect(cleanPayerName("   ")).toBeNull();
    expect(cleanPayerName(null)).toBeNull();
    // By graphemes: a family emoji is one character, never cut in half.
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    expect(cleanPayerName(family.repeat(61))).toBe(family.repeat(60));
  });
});

/** Resolves when `n` callers have arrived, or after `ms` for a caller still waiting. */
function rendezvous(n: number, ms: number): () => Promise<void> {
  let arrived = 0;
  const waiting: Array<{ release: () => void; timer: ReturnType<typeof setTimeout> }> = [];
  return () =>
    new Promise<void>((resolve) => {
      arrived += 1;
      if (arrived >= n) {
        for (const w of waiting.splice(0)) {
          clearTimeout(w.timer);
          w.release();
        }
        resolve();
        return;
      }
      const w = {
        release: resolve,
        timer: setTimeout(() => {
          waiting.splice(waiting.indexOf(w), 1);
          resolve();
        }, ms),
      };
      waiting.push(w);
    });
}
