import { parseUsd, usd, type Usd } from "@settle/contracts";
import { depositEntry, holder, payoutReserveEntry, userAvailable, userReserved } from "@settle/domain";
import { createFakeBanks, createFakeNotifier, createFakeOfframp, createFakeWallet, FixedClock, memoryStore } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { Repos, StepUpPurpose, UnitOfWork } from "@settle/ports";
import { randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { requestStepUp } from "../identity/stepUp.js";
import { confirmCashout } from "../payouts/confirm.js";
import { createQuote } from "../payouts/quote.js";
import { detailOf } from "../payouts/refusal.js";
import { confirmTransfer, TRANSFER_SEND, type ConfirmTransferDeps } from "./confirm.js";
import { quoteSend } from "./quote.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
const ADA_ADDR = "0x1200000000000000000000000000000000aaab34";
const BOB_ADDR = "0xb0b0000000000000000000000000000000000b0b";
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false };

let clock: FixedClock;
let notifier: ReturnType<typeof createFakeNotifier>;
let adaBank = "";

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
  notifier = createFakeNotifier();
  await t.owner`insert into users (id, username, display_name, wallet_status) values (${ADA}, 'ada', 'Ada', 'ready'), (${BOB}, 'bob', 'Bob', 'ready')`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('email', 'bob@example.com', ${BOB})`;
  await t.uow.run(async (r) => {
    await r.accounts.insertWallet({ userId: ADA, provider: "fake", providerAccountId: "acct-ada", addresses: [{ chain: "base", address: ADA_ADDR }], now: NOW });
    await r.accounts.insertWallet({ userId: BOB, provider: "fake", providerAccountId: "acct-bob", addresses: [{ chain: "base", address: BOB_ADDR }], now: NOW });
    await r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: NOW });
  });
  adaBank = (await t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${ADA}`)[0]?.id ?? "";
  await config("fee_schedule", 1, { cashoutFeeBps: 80 });
  await config("limit_tiers", 1, LIMITS);
  await config("risk_settings", 1, RISK);
  await config("feature_flags", 1, FLAGS);
});

const random = {
  bytes: (n: number) => new Uint8Array(randomBytes(n)),
  digits: (n: number) => Array.from({ length: n }, () => String(randomInt(10))).join(""),
};
const deps = (over: Partial<ConfirmTransferDeps> = {}): ConfirmTransferDeps => ({
  uow: t.uow,
  clock,
  wallet: createFakeWallet(),
  pepper: "test-pepper",
  random,
  ...over,
});
const cashoutDeps = (uow: UnitOfWork = t.uow) => ({
  uow,
  clock,
  banks: createFakeBanks(),
  offramp: createFakeOfframp({ store: memoryStore(), clock }),
  pepper: "test-pepper",
  random,
});

async function sendQuote(amount: string, userId = ADA, username = "bob"): Promise<string> {
  const q = await quoteSend(deps(), userId, { username, amount: parseUsd(amount) });
  if (q.kind !== "ok") throw new Error(`quote failed: ${JSON.stringify(q)}`);
  return q.value.quoteId;
}
async function cashoutQuote(amount: string): Promise<string> {
  const q = await createQuote(cashoutDeps(), ADA, { amountUsd: parseUsd(amount), bankAccountId: adaBank });
  if (q.kind !== "ok") throw new Error(`quote failed: ${JSON.stringify(q)}`);
  return q.value.id;
}

/** Sends a step-up code for `subjectId` and returns it, as the person would read it. */
async function codeFor(subjectId: string, purpose: StepUpPurpose = "send", userId = ADA, email = "ada@example.com"): Promise<string> {
  const sent = await requestStepUp({ uow: t.uow, clock, notifier, pepper: "test-pepper", random }, { userId, purpose, subjectId });
  if (sent.kind !== "ok") throw new Error("step-up request failed");
  const code = await notifier.lastCode(email);
  if (!code) throw new Error("no code");
  return code;
}

const balances = async (userId = ADA) =>
  t.uow.run(async (r: Repos) => {
    await r.ledger.ensureAccount(userReserved(userId), "user_reserved");
    return { available: await r.ledger.balance(userAvailable(userId)), reserved: await r.ledger.balance(userReserved(userId)) };
  });
const count = async (table: "transfers" | "payouts" | "outbox" | "transfer_events") =>
  (await t.owner<{ n: number }[]>`select count(*)::int as n from ${t.owner(table)}`)[0]?.n;
const quoteUsed = async (id: string) => (await t.owner<{ used_at: Date | null }[]>`select used_at from transfer_quotes where id = ${id}`)[0]?.used_at ?? null;
/** Resolves when `n` callers have arrived, or after `ms` for a caller still waiting. Clears its timers. */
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
      const w = { release: resolve, timer: setTimeout(() => {
        waiting.splice(waiting.indexOf(w), 1);
        resolve();
      }, ms) };
      waiting.push(w);
    });
}
const codeOf = (o: { kind: string; code?: string }) => (o.kind === "rejected" ? o.code : o.kind);

describe("confirmTransfer", () => {
  it("reserves amount + buffer: transfer row, reserve entry, used quote and one transfer.send message", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await sendQuote("50");
    const r = await confirmTransfer(deps(), ADA, { quoteId, code: await codeFor(quoteId) });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    expect(r.value.state).toBe("reserved");
    expect(r.value.serial).toMatch(/^STL-[0-9A-HJKMNP-TV-Z]{4}-[0-9]{4}$/);
    const [x] = await t.owner<Record<string, unknown>[]>`select * from transfers where id = ${r.value.transferId}`;
    expect(x).toMatchObject({
      user_id: ADA,
      serial: r.value.serial,
      quote_id: quoteId,
      kind: "send",
      recipient_user_id: BOB,
      withdraw_address_id: null,
      to_address: BOB_ADDR,
      amount_usd: "50000000",
      buffer_usd: "100000",
      link_id: null,
      state: "reserved",
      state_version: 0,
      created_at: NOW,
    });
    expect(await balances()).toEqual({ available: parseUsd("49.90"), reserved: parseUsd("50.10") });
    expect(await quoteUsed(quoteId)).toEqual(NOW);
    const msgs = await t.owner<{ topic: string; key: string; payload: unknown }[]>`select topic, key, payload from outbox`;
    expect(msgs).toEqual([{ topic: TRANSFER_SEND, key: r.value.transferId, payload: { transferId: r.value.transferId } }]);
    expect(TRANSFER_SEND).toBe("transfer.send");
    const keys = await t.owner<{ idempotency_key: string }[]>`select idempotency_key from journal_entries where idempotency_key like 'transfer:%'`;
    expect(keys).toEqual([{ idempotency_key: `transfer:${r.value.transferId}:reserve` }]);
  });

  it("a send and a cash-out confirmed together cannot overspend", async () => {
    await credit(ADA, parseUsd("60"));
    const sq = await sendQuote("50");
    const sc = await codeFor(sq, "send");
    const cq = await cashoutQuote("50");
    const cc = await codeFor(cq, "cash_out");
    // Force the race: each confirm waits (up to 1 s) for the other before reading the balance, so without
    // the shared user lock both would read $60. With it the second still waits on the lock while the first
    // gives up waiting, reserves and commits; only then does the second read the balance.
    const meet = rendezvous(2, 1_000);
    const racing: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) =>
          fn({
            ...r,
            ledger: {
              ...r.ledger,
              balance: async (k) => {
                if (k === userAvailable(ADA)) await meet();
                return r.ledger.balance(k);
              },
            },
          }),
        ),
    };
    const results = await Promise.all([
      confirmTransfer(deps({ uow: racing }), ADA, { quoteId: sq, code: sc }),
      confirmCashout(cashoutDeps(racing), ADA, { quoteId: cq, code: cc }),
    ]);
    expect(results.map(codeOf).sort()).toEqual(["INSUFFICIENT_BALANCE", "ok"]);
    expect(((await count("transfers")) ?? 0) + ((await count("payouts")) ?? 0)).toBe(1);
    expect(await count("outbox")).toBe(1);
    const b = await balances();
    expect(b.available + b.reserved).toBe(parseUsd("60"));
    expect(b.available >= 0n).toBe(true);
  });

  it("the daily limit counts sends and cash-outs together", async () => {
    await credit(ADA, parseUsd("400"));
    // A send quoted while the day is still empty; then a $150 cash-out confirms; the send is now over.
    const sq = await sendQuote("60");
    const cq = await cashoutQuote("150");
    expect(codeOf(await confirmCashout(cashoutDeps(), ADA, { quoteId: cq, code: await codeFor(cq, "cash_out") }))).toBe("ok");
    const refused = await confirmTransfer(deps(), ADA, { quoteId: sq, code: await codeFor(sq) });
    expect(codeOf(refused)).toBe("LIMIT_EXCEEDED");
    expect(detailOf(refused)).toEqual({ remainingUsd: "50000000" });
    expect(await quoteUsed(sq)).toBeNull();
    // $150 cashed out + $50 sent fills the $200 day: not even a $1 cash-out can be quoted now.
    const s2 = await sendQuote("50");
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: s2, code: await codeFor(s2) }))).toBe("ok");
    const c2 = await cashoutQuote("1").catch((e: Error) => e.message);
    expect(c2).toMatch(/LIMIT_EXCEEDED/);
  });

  it("a cash-out confirm counts today's sends", async () => {
    await credit(ADA, parseUsd("400"));
    const cq = await cashoutQuote("100");
    const sq = await sendQuote("150");
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: sq, code: await codeFor(sq) }))).toBe("ok");
    expect(codeOf(await confirmCashout(cashoutDeps(), ADA, { quoteId: cq, code: await codeFor(cq, "cash_out") }))).toBe("LIMIT_EXCEEDED");
  });

  it("confirming the same quote twice returns one transfer", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await sendQuote("50");
    const code = await codeFor(quoteId);
    const meet = rendezvous(2, 1_000);
    const racing: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) =>
          fn({
            ...r,
            identity: {
              ...r.identity,
              consumeStepUpCode: async (id, now) => {
                await meet();
                return r.identity.consumeStepUpCode(id, now);
              },
            },
          }),
        ),
    };
    const [a, b] = await Promise.all([
      confirmTransfer(deps({ uow: racing }), ADA, { quoteId, code }),
      confirmTransfer(deps({ uow: racing }), ADA, { quoteId, code }),
    ]);
    if (a.kind !== "ok" || b.kind !== "ok") throw new Error(JSON.stringify([a, b]));
    expect(a.value).toEqual(b.value);
    // A later tap (the code now used) still gets the same transfer back.
    expect(await confirmTransfer(deps(), ADA, { quoteId, code })).toEqual(a);
    expect(await count("transfers")).toBe(1);
    expect(await count("outbox")).toBe(1);
    expect(await balances()).toEqual({ available: parseUsd("49.90"), reserved: parseUsd("50.10") });
  });

  it("a code issued for another quote id does not confirm this one", async () => {
    await credit(ADA, parseUsd("100"));
    const q1 = await sendQuote("50");
    const q2 = await sendQuote("20");
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: q2, code: await codeFor(q1) }))).toBe("CODE_INVALID");
    // Nor does a cash-out code for this very quote id.
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: q2, code: await codeFor(q2, "cash_out") }))).toBe("CODE_INVALID");
    expect(await count("transfers")).toBe(0);
    expect(await quoteUsed(q2)).toBeNull();
  });

  it("another user's quote id is NOT_FOUND, even with a code that user requested for it", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await sendQuote("50");
    const bobCode = await codeFor(quoteId, "send", BOB, "bob@example.com");
    expect(codeOf(await confirmTransfer(deps(), BOB, { quoteId, code: bobCode }))).toBe("NOT_FOUND");
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: "not-an-id", code: bobCode }))).toBe("NOT_FOUND");
    expect(await count("transfers")).toBe(0);
  });

  it("sendsPaused refuses confirm, before the code is tried", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await sendQuote("50");
    const code = await codeFor(quoteId);
    await config("feature_flags", 2, { ...FLAGS, sendsPaused: true }, "2026-11-01");
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code }))).toBe("SENDS_PAUSED");
    expect((await t.owner<{ attempts: number }[]>`select attempts from step_up_codes`)[0]?.attempts).toBe(0);
    expect(await count("transfers")).toBe(0);
    expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
  });

  it("an expired quote, a locked account and a sender wallet not ready are refused", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await sendQuote("50");
    const code = await codeFor(quoteId);
    await t.owner`update users set money_out_locked_until = '2026-11-20T10:00:00Z' where id = ${ADA}`;
    const locked = await confirmTransfer(deps(), ADA, { quoteId, code });
    expect(codeOf(locked)).toBe("MONEY_OUT_LOCKED");
    expect(detailOf(locked)).toEqual({ unlockAt: "2026-11-20T10:00:00.000Z" });
    await t.owner`update users set money_out_locked_until = null, wallet_status = 'pending' where id = ${ADA}`;
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code }))).toBe("WALLET_NOT_READY");
    await t.owner`update users set wallet_status = 'ready' where id = ${ADA}`;
    clock.advance(60_000);
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code }))).toBe("QUOTE_EXPIRED");
    expect(await count("transfers")).toBe(0);
    expect(await quoteUsed(quoteId)).toBeNull();
  });

  it("a quote that expires while the confirm waits for the lock is QUOTE_EXPIRED and reserves nothing", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await sendQuote("50");
    const code = await codeFor(quoteId);
    const slow: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) =>
          fn({
            ...r,
            accounts: {
              ...r.accounts,
              lockCashoutProfile: async (id) => {
                clock.advance(60_000);
                return r.accounts.lockCashoutProfile(id);
              },
            },
          }),
        ),
    };
    expect(codeOf(await confirmTransfer(deps({ uow: slow }), ADA, { quoteId, code }))).toBe("QUOTE_EXPIRED");
    expect(await count("transfers")).toBe(0);
    expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
  });

  it("a balance that covers the amount but not amount + buffer is INSUFFICIENT_BALANCE; the code and quote stay unused", async () => {
    await credit(ADA, parseUsd("100.10"));
    const quoteId = await sendQuote("100");
    // Spend a cent after the quote.
    await t.uow.run(async (r) => {
      await r.ledger.ensureAccount(userReserved(ADA), "user_reserved");
      await r.ledger.post(payoutReserveEntry({ payoutId: "0192f0a0-0000-7000-8000-00000000cccc", userId: ADA, amount: usd(10_000n) }));
    });
    const code = await codeFor(quoteId);
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code }))).toBe("INSUFFICIENT_BALANCE");
    expect(await quoteUsed(quoteId)).toBeNull();
    expect((await t.owner<{ used_at: Date | null; attempts: number }[]>`select used_at, attempts from step_up_codes`)[0]).toEqual({ used_at: null, attempts: 0 });
  });

  it("limits are checked with the quote's limits version, not today's", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await sendQuote("50");
    await config("limit_tiers", 2, { tiers: { ...LIMITS.tiers, "1": { dailyUsd: "10.00", perTxUsd: "10.00" } } }, "2026-11-01");
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code: await codeFor(quoteId) }))).toBe("ok");
  });

  it("reserve, transfer row and outbox message commit together", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await sendQuote("50");
    const code = await codeFor(quoteId);
    const failing: UnitOfWork = {
      run: (fn) => t.uow.run((r) => fn({ ...r, outbox: { enqueue: async () => { throw new Error("outbox down"); } } })),
    };
    await expect(confirmTransfer(deps({ uow: failing }), ADA, { quoteId, code })).rejects.toThrow("outbox down");
    expect(await count("transfers")).toBe(0);
    expect(await count("transfer_events")).toBe(0);
    expect(await count("outbox")).toBe(0);
    expect(await quoteUsed(quoteId)).toBeNull();
    expect(await t.owner`select 1 from journal_entries where idempotency_key like 'transfer:%'`).toHaveLength(0);
    expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
    // The code was not consumed either: a retry succeeds.
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code }))).toBe("ok");
  });

  it("a withdraw quote is refused until withdrawals are built (Task 8 re-screens at confirm)", async () => {
    await credit(ADA, parseUsd("100"));
    const id = "0192f0a0-0000-7000-8000-00000000aaaa";
    await t.owner`insert into transfer_quotes (id, user_id, kind, withdraw_address_id, to_address, amount_usd, buffer_usd, estimate_usd, risk_version, limits_version, flags_version, expires_at, created_at)
      values (${id}, ${ADA}, 'withdraw', ${"0192f0a0-0000-7000-8000-00000000bbbb"}, ${BOB_ADDR}, 5000000, 100000, 50000, 1, 1, 1, ${new Date(NOW.getTime() + 60_000)}, ${NOW})`;
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: id, code: await codeFor(id, "withdraw") }))).toBe("WITHDRAWALS_OFF");
    expect(await count("transfers")).toBe(0);
  });
});
