import { parseUsd, type Usd } from "@settle/contracts";
import { depositEntry, holder, userAvailable, userReserved } from "@settle/domain";
import { createFakeBanks, createFakeNotifier, createFakeOfframp, FixedClock, memoryStore } from "@settle/fakes";
import { pushKeys, pushOn, useTestDb } from "@settle/persistence/testing";
import type { Repos, UnitOfWork } from "@settle/ports";
import { randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { requestStepUp } from "../identity/stepUp.js";
import { confirmCashout, type ConfirmDeps } from "./confirm.js";
import { createQuote } from "./quote.js";
import { detailOf } from "./refusal.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };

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
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: NOW }));
  adaBank = (await t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${ADA}`)[0]?.id ?? "";
  await config("fee_schedule", 1, { cashoutFeeBps: 80 });
  await config("limit_tiers", 1, LIMITS);
  await config("risk_settings", 1, RISK);
  await config("feature_flags", 1, { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true });
});

const random = {
  bytes: (n: number) => new Uint8Array(randomBytes(n)),
  digits: (n: number) => Array.from({ length: n }, () => String(randomInt(10))).join(""),
};
const deps = (over: Partial<ConfirmDeps> = {}): ConfirmDeps => ({
  uow: t.uow,
  clock,
  banks: createFakeBanks(),
  offramp: createFakeOfframp({ store: memoryStore(), clock }),
  pepper: "test-pepper",
  random,
  ...over,
});

async function quoteOf(amount: string, userId = ADA): Promise<string> {
  const q = await createQuote(deps(), userId, { amountUsd: parseUsd(amount), bankAccountId: adaBank });
  if (q.kind !== "ok") throw new Error(`quote failed: ${JSON.stringify(q)}`);
  return q.value.id;
}

/** Sends a step-up code for the quote and returns it, as the person would read it. */
async function codeFor(quoteId: string, userId = ADA, email = "ada@example.com"): Promise<string> {
  const sent = await requestStepUp({ uow: t.uow, clock, notifier, pepper: "test-pepper", random }, { userId, purpose: "cash_out", subjectId: quoteId });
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
const count = async (table: "payouts" | "outbox" | "payout_events") =>
  (await t.owner<{ n: number }[]>`select count(*)::int as n from ${t.owner(table)}`)[0]?.n;
const quoteUsed = async (id: string) => (await t.owner<{ used_at: Date | null }[]>`select used_at from payout_quotes where id = ${id}`)[0]?.used_at ?? null;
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

describe("confirmCashout", () => {
  it("reserves the quoted amount: payout row, reserve entry, used quote and one payout.initiate message", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await quoteOf("50");
    const r = await confirmCashout(deps(), ADA, { quoteId, code: await codeFor(quoteId) });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    expect(r.value.state).toBe("reserved");
    expect(r.value.serial).toMatch(/^STL-[0-9A-HJKMNP-TV-Z]{4}-[0-9]{4}$/);
    const [p] = await t.owner<Record<string, unknown>[]>`select * from payouts where id = ${r.value.payoutId}`;
    expect(p).toMatchObject({
      user_id: ADA,
      quote_id: quoteId,
      bank_account_id: adaBank,
      bank_label: "GTBank ···6789",
      amount_usd: "50000000",
      fee_usd: "400000",
      fee_bps: 80,
      ngn_net_kobo: "7027030",
      effective_rate: "1416.74",
      funding_mode: "deposit_address",
      state: "reserved",
      state_version: 0,
      fee_version: 1,
      risk_version: 1,
      limits_version: 1,
      created_at: NOW,
      updated_at: NOW,
    });
    expect(await balances()).toEqual({ available: parseUsd("50"), reserved: parseUsd("50") });
    expect(await quoteUsed(quoteId)).toEqual(NOW);
    const msgs = await t.owner<{ topic: string; key: string; payload: unknown }[]>`select topic, key, payload from outbox`;
    expect(msgs).toEqual([{ topic: "payout.initiate", key: r.value.payoutId, payload: { payoutId: r.value.payoutId } }]);
    const events = await t.owner<{ from_state: string | null; to_state: string; at: Date }[]>`select from_state, to_state, at from payout_events`;
    expect(events).toEqual([{ from_state: null, to_state: "reserved", at: NOW }]);
  });

  it("queues a limit-near push once a day, when the day's total reaches 90% of the limit", async () => {
    await pushOn(t, ADA);
    await credit(ADA, parseUsd("300"));
    const confirm = async (amount: string) => {
      const quoteId = await quoteOf(amount);
      expect(codeOf(await confirmCashout(deps(), ADA, { quoteId, code: await codeFor(quoteId) }))).toBe("ok");
    };
    await confirm("179");
    expect(await pushKeys(t)).toEqual([]);
    await confirm("1");
    await confirm("10");
    expect(await pushKeys(t)).toEqual([expect.stringMatching(new RegExp(`^limit_near:${ADA}:\\d{4}-\\d\\d-\\d\\d$`))]);
  });

  it("two concurrent confirms cannot overspend", async () => {
    await credit(ADA, parseUsd("60"));
    const q1 = await quoteOf("50");
    const c1 = await codeFor(q1);
    const q2 = await quoteOf("50");
    const c2 = await codeFor(q2);
    // Force the race: each confirm waits (up to 1 s) for the other before reading the balance, so
    // without the user lock both would read $60. With the lock the second is still blocked on it, the
    // first gives up waiting, reserves and commits, and only then does the second read the balance.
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
      confirmCashout(deps({ uow: racing }), ADA, { quoteId: q1, code: c1 }),
      confirmCashout(deps({ uow: racing }), ADA, { quoteId: q2, code: c2 }),
    ]);
    expect(results.map(codeOf).sort()).toEqual(["INSUFFICIENT_BALANCE", "ok"]);
    expect(await balances()).toEqual({ available: parseUsd("10"), reserved: parseUsd("50") });
    expect(await count("payouts")).toBe(1);
    expect(await count("outbox")).toBe(1);
  });

  it("with the user lock bypassed, the in-transaction balance re-check still stops an overspend", async () => {
    await credit(ADA, parseUsd("60"));
    const q1 = await quoteOf("50");
    const c1 = await codeFor(q1);
    const q2 = await quoteOf("50");
    const c2 = await codeFor(q2);
    // No mutex: both confirms take a plain read of the profile, and each waits for the other before reading
    // the balance, so both pass the limits check on $60. Only the re-check after the reserve can stop one.
    const meet = rendezvous(2, 1_000);
    const unlocked: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) =>
          fn({
            ...r,
            accounts: { ...r.accounts, lockCashoutProfile: (id) => r.accounts.getCashoutProfile(id) },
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
    const results = await Promise.allSettled([
      confirmCashout(deps({ uow: unlocked }), ADA, { quoteId: q1, code: c1 }),
      confirmCashout(deps({ uow: unlocked }), ADA, { quoteId: q2, code: c2 }),
    ]);
    expect(results.map((x) => (x.status === "fulfilled" ? codeOf(x.value) : "threw")).sort()).toEqual(["ok", "threw"]);
    expect(await balances()).toEqual({ available: parseUsd("10"), reserved: parseUsd("50") });
    expect(await count("payouts")).toBe(1);
    expect(await count("outbox")).toBe(1);
  });

  it("confirming the same quote twice returns one payout", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await quoteOf("50");
    const code = await codeFor(quoteId);
    // Force the race as above, at the code: without the lock both would reach it before either commits.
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
      confirmCashout(deps({ uow: racing }), ADA, { quoteId, code }),
      confirmCashout(deps({ uow: racing }), ADA, { quoteId, code }),
    ]);
    if (a.kind !== "ok" || b.kind !== "ok") throw new Error(JSON.stringify([a, b]));
    expect(a.value).toEqual(b.value);
    // A later tap (the code now used) still gets the same payout back.
    expect(await confirmCashout(deps(), ADA, { quoteId, code })).toEqual(a);
    expect(await count("payouts")).toBe(1);
    expect(await count("outbox")).toBe(1);
    expect(await balances()).toEqual({ available: parseUsd("50"), reserved: parseUsd("50") });
  });

  it("a fee change after the quote keeps the quoted fee", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await quoteOf("50");
    await config("fee_schedule", 2, { cashoutFeeBps: 200 }, "2026-11-01");
    const r = await confirmCashout(deps(), ADA, { quoteId, code: await codeFor(quoteId) });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    const [p] = await t.owner<{ fee_bps: number; fee_usd: string; fee_version: number }[]>`select fee_bps, fee_usd, fee_version from payouts`;
    expect(p).toEqual({ fee_bps: 80, fee_usd: "400000", fee_version: 1 });
  });

  it("limits are checked with the quote's limits version, not today's", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await quoteOf("50");
    const tight = { tiers: { ...LIMITS.tiers, "1": { dailyUsd: "10.00", perTxUsd: "10.00", inDailyUsd: "1000.00" } } };
    await config("limit_tiers", 2, tight, "2026-11-01");
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId, code: await codeFor(quoteId) }))).toBe("ok");
  });

  it("an expired quote is QUOTE_EXPIRED and reserves nothing", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await quoteOf("50");
    const code = await codeFor(quoteId);
    clock.advance(60_000);
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId, code }))).toBe("QUOTE_EXPIRED");
    expect(await count("payouts")).toBe(0);
    expect(await count("outbox")).toBe(0);
    expect(await quoteUsed(quoteId)).toBeNull();
    expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
    // The code was not even tried.
    expect((await t.owner<{ attempts: number }[]>`select attempts from step_up_codes`)[0]?.attempts).toBe(0);
  });

  it("a wrong code reserves nothing and counts an attempt", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await quoteOf("50");
    const code = await codeFor(quoteId);
    const wrong = code === "000000" ? "000001" : "000000";
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId, code: wrong }))).toBe("CODE_INVALID");
    expect((await t.owner<{ attempts: number; used_at: Date | null }[]>`select attempts, used_at from step_up_codes`)[0]).toEqual({ attempts: 1, used_at: null });
    expect(await count("payouts")).toBe(0);
    expect(await quoteUsed(quoteId)).toBeNull();
    expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
    // The right code still works afterwards.
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId, code }))).toBe("ok");
  });

  it("a code sent for another quote does not confirm this one", async () => {
    await credit(ADA, parseUsd("100"));
    const q1 = await quoteOf("50");
    const q2 = await quoteOf("20");
    const forQ1 = await codeFor(q1);
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId: q2, code: forQ1 }))).toBe("CODE_INVALID");
    expect(await count("payouts")).toBe(0);
  });

  it("a quote that expires while the confirm waits for the lock is QUOTE_EXPIRED and reserves nothing", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await quoteOf("50");
    const code = await codeFor(quoteId);
    // Pre-flight and the code check pass at NOW; the lock is granted a minute later, after the quote's 60 s.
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
    expect(codeOf(await confirmCashout(deps({ uow: slow }), ADA, { quoteId, code }))).toBe("QUOTE_EXPIRED");
    expect(await count("payouts")).toBe(0);
    expect(await count("outbox")).toBe(0);
    expect(await quoteUsed(quoteId)).toBeNull();
    expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
  });

  it("money_out_locked_until in the future refuses with unlockAt", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await quoteOf("50");
    const code = await codeFor(quoteId);
    await t.owner`update users set money_out_locked_until = '2026-11-20T10:00:00Z' where id = ${ADA}`;
    const r = await confirmCashout(deps(), ADA, { quoteId, code });
    expect(codeOf(r)).toBe("MONEY_OUT_LOCKED");
    expect(detailOf(r)).toEqual({ unlockAt: "2026-11-20T10:00:00.000Z" });
    expect(await count("payouts")).toBe(0);
    expect(await quoteUsed(quoteId)).toBeNull();
  });

  it("paused, wallet not ready and another user's quote are refused before the code is tried", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await quoteOf("50");
    const code = await codeFor(quoteId);
    expect(codeOf(await confirmCashout(deps(), BOB, { quoteId, code }))).toBe("NOT_FOUND");
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId: "not-an-id", code }))).toBe("NOT_FOUND");
    await t.owner`update users set wallet_status = 'pending' where id = ${ADA}`;
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId, code }))).toBe("WALLET_NOT_READY");
    await config("feature_flags", 2, { payoutsPaused: true, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }, "2026-11-01");
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId, code }))).toBe("PAYOUTS_PAUSED");
    expect((await t.owner<{ attempts: number }[]>`select attempts from step_up_codes`)[0]?.attempts).toBe(0);
    expect(await count("payouts")).toBe(0);
  });

  it("a balance spent after the quote is INSUFFICIENT_BALANCE, and the code and quote stay unused", async () => {
    await credit(ADA, parseUsd("60"));
    const q1 = await quoteOf("50");
    const q2 = await quoteOf("50");
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId: q1, code: await codeFor(q1) }))).toBe("ok");
    const c2 = await codeFor(q2);
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId: q2, code: c2 }))).toBe("INSUFFICIENT_BALANCE");
    expect(await quoteUsed(q2)).toBeNull();
    const codes = await t.owner<{ subject_id: string; used_at: Date | null }[]>`select subject_id, used_at from step_up_codes where subject_id = ${q2}`;
    expect(codes).toEqual([{ subject_id: q2, used_at: null }]);
    // The correct code spent no attempt: refusals after it never use up the person's five.
    const attempts = async () => (await t.owner<{ attempts: number }[]>`select attempts from step_up_codes where subject_id = ${q2}`)[0]?.attempts;
    expect(await attempts()).toBe(0);
    for (let n = 0; n < 6; n++) expect(codeOf(await confirmCashout(deps(), ADA, { quoteId: q2, code: c2 }))).toBe("INSUFFICIENT_BALANCE");
    expect(await attempts()).toBe(0);
  });

  it("funds from the account only when the flag is on and the provider supports it", async () => {
    await credit(ADA, parseUsd("100"));
    await config("feature_flags", 2, { payoutsPaused: false, offrampFromAccount: true, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }, "2026-11-01");
    const q1 = await quoteOf("10");
    const r1 = await confirmCashout(deps(), ADA, { quoteId: q1, code: await codeFor(q1) });
    if (r1.kind !== "ok") throw new Error(JSON.stringify(r1));
    const fake = createFakeOfframp({ store: memoryStore(), clock });
    const depositOnly = { ...fake, manifest: { ...fake.manifest, funding: ["deposit_address" as const] } };
    const q2 = await quoteOf("10");
    const r2 = await confirmCashout(deps({ offramp: depositOnly }), ADA, { quoteId: q2, code: await codeFor(q2) });
    if (r2.kind !== "ok") throw new Error(JSON.stringify(r2));
    const modes = Object.fromEntries(
      (await t.owner<{ id: string; funding_mode: string }[]>`select id, funding_mode from payouts`).map((p) => [p.id, p.funding_mode]),
    );
    expect(modes).toEqual({ [r1.value.payoutId]: "from_account", [r2.value.payoutId]: "deposit_address" });
  });

  it("reserve, payout row and outbox message commit together", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await quoteOf("50");
    const code = await codeFor(quoteId);
    // Fails after the payout insert and the reserve posting: the whole transaction must roll back.
    const failing: UnitOfWork = {
      run: (fn) => t.uow.run((r) => fn({ ...r, outbox: { enqueue: async () => { throw new Error("outbox down"); } } })),
    };
    await expect(confirmCashout(deps({ uow: failing }), ADA, { quoteId, code })).rejects.toThrow("outbox down");
    expect(await count("payouts")).toBe(0);
    expect(await count("payout_events")).toBe(0);
    expect(await count("outbox")).toBe(0);
    expect(await quoteUsed(quoteId)).toBeNull();
    expect(await t.owner`select 1 from journal_entries where idempotency_key like 'payout:%'`).toHaveLength(0);
    expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
    // The code was not consumed either: a retry succeeds.
    expect(codeOf(await confirmCashout(deps(), ADA, { quoteId, code }))).toBe("ok");
  });
});
