import { newId, parseUsd, usd, type Usd } from "@settle/contracts";
import { depositEntry, holder, payoutReserveEntry, userAvailable, userReserved } from "@settle/domain";
import { createFakeBanks, createFakeNotifier, createFakeOfframp, createFakeScreening, createFakeWallet, FixedClock, memoryStore, type FakeScreening } from "@settle/fakes";
import { pushKeys, pushOn, useTestDb } from "@settle/persistence/testing";
import type { Repos, ScreeningProvider, StepUpPurpose, UnitOfWork } from "@settle/ports";
import { randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { requestStepUp } from "../identity/stepUp.js";
import { confirmCashout } from "../payouts/confirm.js";
import { createQuote } from "../payouts/quote.js";
import { detailOf } from "../payouts/refusal.js";
import { confirmTransfer, TRANSFER_SEND, type ConfirmTransferDeps } from "./confirm.js";
import { quoteSend } from "./quote.js";
import { quoteWithdraw } from "./quoteWithdraw.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
const ADA_ADDR = "0x1200000000000000000000000000000000aaab34";
const BOB_ADDR = "0xb0b0000000000000000000000000000000000b0b";
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };

let clock: FixedClock;
let notifier: ReturnType<typeof createFakeNotifier>;
let screening: FakeScreening;
let screened: string[];
let adaBank = "";

async function config(kind: string, version: number, value: unknown, from = "1970-01-01") {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, ${from}, 'seed', 'test')`;
}

async function credit(userId: string, amount: Usd, tag = "a") {
  await t.uow.run(async (r) => {
    await r.ledger.ensureAccount(holder("fake", "acct", "USDC"), "holder");
    await r.ledger.ensureAccount(userAvailable(userId), "user_available");
    await r.ledger.post(
      depositEntry({ userId, provider: "fake", providerAccountId: "acct", asset: "USDC", chain: "base", txHash: `0x${tag.repeat(64)}`, logIndex: 0, amount }),
    );
  });
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  notifier = createFakeNotifier();
  screening = createFakeScreening({ store: memoryStore() });
  screened = [];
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
  screening: { ...screening, screenAddress: (i) => (screened.push(i.address), screening.screenAddress(i)) },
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

  it("queues a limit-near push when a send takes the day to 90% of the limit", async () => {
    await pushOn(t, ADA);
    await credit(ADA, parseUsd("300"));
    const quoteId = await sendQuote("180");
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code: await codeFor(quoteId) }))).toBe("ok");
    expect(await pushKeys(t)).toEqual([expect.stringMatching(new RegExp(`^limit_near:${ADA}:`))]);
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
    // The D20 verify hint rides along: Tier 2 would hold the day.
    expect(detailOf(refused)).toEqual({ remainingUsd: "50000000", verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" });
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

  it("a request paid or closed after the quote is refused at confirm and nothing is reserved", async () => {
    await credit(ADA, parseUsd("100"));
    const mk = async (): Promise<{ linkId: string; quoteId: string }> => {
      const linkId = newId();
      await t.owner`insert into payment_links (id, user_id, slug, amount, status, expires_at, created_at)
        values (${linkId}, ${BOB}, ${linkId.slice(-8)}, 20000000, 'open', ${new Date(NOW.getTime() + 3_600_000)}, ${NOW})`;
      const q = await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("20"), linkId });
      if (q.kind !== "ok") throw new Error(`quote failed: ${JSON.stringify(q)}`);
      return { linkId, quoteId: q.value.quoteId };
    };
    for (const status of ["paid", "closed"]) {
      const { linkId, quoteId } = await mk();
      const code = await codeFor(quoteId);
      await t.owner`update payment_links set status = ${status} where id = ${linkId}`;
      expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code }))).toBe("REQUEST_NOT_FOUND");
      expect(await quoteUsed(quoteId)).toBeNull();
      expect(await count("transfers")).toBe(0);
      expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
      expect((await t.owner<{ attempts: number; used_at: Date | null }[]>`select attempts, used_at from step_up_codes`).every((c) => c.attempts === 0 && c.used_at === null)).toBe(true);
    }
    // An expired link is refused too.
    const { linkId, quoteId } = await mk();
    const code = await codeFor(quoteId);
    await t.owner`update payment_links set expires_at = ${NOW} where id = ${linkId}`;
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code }))).toBe("REQUEST_NOT_FOUND");
    expect(await count("transfers")).toBe(0);
  });

  describe("a request is paid once while a send is in flight", () => {
    const CY = "0192f0a0-0000-7000-8000-000000000003";
    const CY_ADDR = "0xc700000000000000000000000000000000000c70";
    async function addCy() {
      await t.owner`insert into users (id, username, display_name, wallet_status) values (${CY}, 'cy', 'Cy', 'ready')`;
      await t.owner`insert into contacts (kind, value, user_id) values ('email', 'cy@example.com', ${CY})`;
      await t.uow.run((r) => r.accounts.insertWallet({ userId: CY, provider: "fake", providerAccountId: "acct-cy", addresses: [{ chain: "base", address: CY_ADDR }], now: NOW }));
      await credit(CY, parseUsd("100"), "c");
    }
    async function openLink(requestedFrom: string | null = null): Promise<string> {
      const linkId = newId();
      await t.owner`insert into payment_links (id, user_id, slug, amount, status, expires_at, created_at, requested_from)
        values (${linkId}, ${BOB}, ${linkId.slice(-8)}, 20000000, 'open', ${new Date(NOW.getTime() + 3_600_000)}, ${NOW}, ${requestedFrom})`;
      return linkId;
    }
    const quoteFor = async (linkId: string, userId = ADA): Promise<string> => {
      const q = await quoteSend(deps(), userId, { username: "bob", amount: parseUsd("20"), linkId });
      if (q.kind !== "ok") throw new Error(`quote failed: ${JSON.stringify(q)}`);
      return q.value.quoteId;
    };
    const usedCodes = async () => (await t.owner<{ n: number }[]>`select count(*)::int as n from step_up_codes where used_at is not null`)[0]?.n;

    it("the same sender's second quote for one link is refused at confirm while the first is in flight, and costs nothing", async () => {
      await credit(ADA, parseUsd("100"));
      const linkId = await openLink();
      const first = await quoteFor(linkId);
      const second = await quoteFor(linkId); // nothing is in flight yet: both quote
      expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: first, code: await codeFor(first) }))).toBe("ok");
      // A third quote now hears it early.
      expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("20"), linkId }))).toBe("REQUEST_NOT_FOUND");
      const code = await codeFor(second);
      expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: second, code }))).toBe("REQUEST_NOT_FOUND");
      expect(await count("transfers")).toBe(1);
      expect(await quoteUsed(second)).toBeNull();
      expect(await usedCodes()).toBe(1); // only the first confirm's code was spent
      expect(await balances()).toEqual({ available: parseUsd("79.90"), reserved: parseUsd("20.10") });
    });

    it("a link addressed to no one is paid once: a second user's confirm is refused", async () => {
      await credit(ADA, parseUsd("100"));
      await addCy();
      const linkId = await openLink(null);
      const a = await quoteFor(linkId, ADA);
      const c = await quoteFor(linkId, CY);
      expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: a, code: await codeFor(a) }))).toBe("ok");
      const cyCode = await codeFor(c, "send", CY, "cy@example.com");
      expect(codeOf(await confirmTransfer(deps(), CY, { quoteId: c, code: cyCode }))).toBe("REQUEST_NOT_FOUND");
      expect(await count("transfers")).toBe(1);
      expect(await balances(CY)).toEqual({ available: parseUsd("100"), reserved: 0n });
    });

    it("after the first transfer fails, the link can be paid again", async () => {
      await credit(ADA, parseUsd("100"));
      const linkId = await openLink();
      const first = await quoteFor(linkId);
      const second = await quoteFor(linkId);
      expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: first, code: await codeFor(first) }))).toBe("ok");
      await t.owner`update transfers set state = 'failed'`;
      expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: second, code: await codeFor(second) }))).toBe("ok");
      expect(await count("transfers")).toBe(2);
      // A failed one never blocks a new quote either.
      await t.owner`update transfers set state = 'failed'`;
      expect(codeOf(await quoteSend(deps(), ADA, { username: "bob", amount: parseUsd("20"), linkId }))).toBe("ok");
    });

    it("two users confirming the same link at once make exactly one transfer", async () => {
      await credit(ADA, parseUsd("100"));
      await addCy();
      const linkId = await openLink(null);
      const a = await quoteFor(linkId, ADA);
      const c = await quoteFor(linkId, CY);
      const codeA = await codeFor(a);
      const codeC = await codeFor(c, "send", CY, "cy@example.com");
      // Each waits (up to 1 s) for the other just before spending its code, i.e. after the link check. Without the
      // link lock both would pass the check; with it the second is still waiting on the lock when the first gives up.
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
      const results = await Promise.all([
        confirmTransfer(deps({ uow: racing }), ADA, { quoteId: a, code: codeA }),
        confirmTransfer(deps({ uow: racing }), CY, { quoteId: c, code: codeC }),
      ]);
      expect(results.map(codeOf).sort()).toEqual(["REQUEST_NOT_FOUND", "ok"]);
      expect(await count("transfers")).toBe(1);
      expect(await count("outbox")).toBe(1);
    });

    it("the database backstop: an insert that slips past the check is REQUEST_NOT_FOUND, never an error", async () => {
      await credit(ADA, parseUsd("100"));
      const linkId = await openLink();
      const first = await quoteFor(linkId);
      const second = await quoteFor(linkId);
      expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId: first, code: await codeFor(first) }))).toBe("ok");
      const blind: UnitOfWork = { run: (fn) => t.uow.run((r) => fn({ ...r, transfers: { ...r.transfers, linkInFlight: async () => false } })) };
      const code = await codeFor(second);
      expect(codeOf(await confirmTransfer(deps({ uow: blind }), ADA, { quoteId: second, code }))).toBe("REQUEST_NOT_FOUND");
      expect(await count("transfers")).toBe(1);
      expect(await balances()).toEqual({ available: parseUsd("79.90"), reserved: parseUsd("20.10") });
      expect(await quoteUsed(second)).toBeNull();
    });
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
    await config("limit_tiers", 2, { tiers: { ...LIMITS.tiers, "1": { dailyUsd: "10.00", perTxUsd: "10.00", inDailyUsd: "1000.00" } } }, "2026-11-01");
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
});

const LEDGER = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
const DAY = 86_400_000;

describe("confirmTransfer: withdrawals", () => {
  beforeEach(async () => {
    await t.owner`update users set tier = 2`;
    await config("feature_flags", 2, { ...FLAGS, withdrawalsEnabled: true });
  });

  /** An address saved a day ago, past its cooling-off. */
  async function saved(address = LEDGER): Promise<string> {
    const id = newId();
    const then = new Date(NOW.getTime() - DAY);
    await t.uow.run(async (r) => {
      await r.withdrawAddresses.insertPending({ id, userId: ADA, chain: "base", address, label: "Cold", screenedAt: then, createdAt: then });
      await r.withdrawAddresses.activate(ADA, id, then, NOW);
    });
    return id;
  }
  async function withdrawQuote(addressId: string, amount = "20"): Promise<string> {
    const q = await quoteWithdraw(deps(), ADA, { addressId, amount: parseUsd(amount) });
    if (q.kind !== "ok") throw new Error(`quote failed: ${JSON.stringify(q)}`);
    return q.value.quoteId;
  }
  const usedCodes = async () => (await t.owner<{ n: number }[]>`select count(*)::int as n from step_up_codes where used_at is null`)[0]?.n;
  const nothingMoved = async (quoteId: string) => {
    expect(await count("transfers")).toBe(0);
    expect(await count("outbox")).toBe(0);
    expect(await quoteUsed(quoteId)).toBeNull();
    expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
  };

  it("re-screens the address and reserves amount + buffer for a withdraw transfer to it", async () => {
    await credit(ADA, parseUsd("100"));
    const addressId = await saved();
    const quoteId = await withdrawQuote(addressId);
    const r = await confirmTransfer(deps(), ADA, { quoteId, code: await codeFor(quoteId, "withdraw") });
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    expect(screened).toEqual([LEDGER]);
    const [x] = await t.owner<Record<string, unknown>[]>`select * from transfers where id = ${r.value.transferId}`;
    expect(x).toMatchObject({ kind: "withdraw", recipient_user_id: null, withdraw_address_id: addressId, to_address: LEDGER, amount_usd: "20000000", state: "reserved" });
    expect(await balances()).toEqual({ available: parseUsd("79.90"), reserved: parseUsd("20.10") });
    // A repeat confirm returns the same transfer without screening again.
    expect(await confirmTransfer(deps(), ADA, { quoteId, code: "000000" })).toEqual(r);
    expect(screened).toEqual([LEDGER]);
  });

  it("an address blocked after it was saved is refused at confirm: nothing is reserved", async () => {
    await credit(ADA, parseUsd("100"));
    const addressId = await saved();
    const quoteId = await withdrawQuote(addressId);
    const code = await codeFor(quoteId, "withdraw");
    await screening.block(LEDGER);
    expect(await confirmTransfer(deps(), ADA, { quoteId, code })).toMatchObject({ kind: "rejected", code: "ADDRESS_BLOCKED" });
    await nothingMoved(quoteId);
    // Refused before the code was tried: it is unused and has no attempt against it.
    expect(await usedCodes()).toBe(1);
    expect(await t.owner`select 1 from step_up_codes where attempts = 0`).toHaveLength(1);
  });

  it("screening unavailable at confirm refuses with SCREENING_UNAVAILABLE and reserves nothing", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await withdrawQuote(await saved());
    const code = await codeFor(quoteId, "withdraw");
    const down: ScreeningProvider = { manifest: { provider: "x", chains: [] }, screenPerson: async () => ({ kind: "unknown", evidence: "timeout" }), screenAddress: async () => ({ kind: "unknown", evidence: "timeout" }) };
    const said = await confirmTransfer(deps({ screening: down }), ADA, { quoteId, code });
    expect(said).toMatchObject({ kind: "rejected", code: "SCREENING_UNAVAILABLE", message: expect.stringMatching(/couldn't check this address right now.*balance is unchanged/i) });
    await nothingMoved(quoteId);
    expect(await usedCodes()).toBe(1);
  });

  it("re-checks the address at confirm: removed, back in cooling-off, or now a Settle user's", async () => {
    await credit(ADA, parseUsd("100"));
    const cases: Array<[string, (id: string) => Promise<unknown>]> = [
      ["ADDRESS_INVALID", (id) => t.uow.run((r) => r.withdrawAddresses.remove(ADA, id, NOW))],
      ["ADDRESS_COOLING_OFF", (id) => t.owner`update withdraw_addresses set usable_from = ${new Date(NOW.getTime() + 1000)} where id = ${id}`],
      ["ADDRESS_IS_SETTLE_USER", () => t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('ethereum', ${LEDGER.toUpperCase().replace("0X", "0x")}, ${BOB}, 'acct-bob')`],
    ];
    for (const [want, change] of cases) {
      const addressId = await saved();
      const quoteId = await withdrawQuote(addressId);
      const code = await codeFor(quoteId, "withdraw");
      await change(addressId);
      expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code })), want).toBe(want);
      await nothingMoved(quoteId);
      await t.owner`update withdraw_addresses set state = 'removed', removed_at = now() where state <> 'removed'`;
      await t.owner`delete from step_up_codes`;
    }
  });

  // Each change lands inside screenAddress: after the pre-flight passed, before the user lock is taken. Only the
  // re-check under the lock can catch it.
  it.each([
    ["removed", "ADDRESS_INVALID", (id: string) => t.uow.run((r) => r.withdrawAddresses.remove(ADA, id, NOW))],
    ["now a Settle wallet", "ADDRESS_IS_SETTLE_USER", () => t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('ethereum', ${LEDGER}, ${BOB}, 'acct-bob')`],
    ["back in cooling-off", "ADDRESS_COOLING_OFF", (id: string) => t.owner`update withdraw_addresses set usable_from = ${new Date(NOW.getTime() + 1000)} where id = ${id}`],
  ] as Array<[string, string, (id: string) => Promise<unknown>]>)("an address %s while screening runs is refused under the lock (%s)", async (_what, want, change) => {
    await credit(ADA, parseUsd("100"));
    const addressId = await saved();
    const quoteId = await withdrawQuote(addressId);
    const code = await codeFor(quoteId, "withdraw");
    let changed = 0;
    const racing: ScreeningProvider = {
      ...screening,
      screenAddress: async (i) => {
        changed += 1;
        await change(addressId);
        return screening.screenAddress(i);
      },
    };
    expect(codeOf(await confirmTransfer(deps({ screening: racing }), ADA, { quoteId, code }))).toBe(want);
    expect(changed).toBe(1);
    await nothingMoved(quoteId);
    // The code was verified but never consumed: the refusal came first, under the lock.
    expect(await t.owner`select 1 from step_up_codes where used_at is null and attempts = 0`).toHaveLength(1);
  });

  it("needs Tier 2 and withdrawals switched on at confirm too", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await withdrawQuote(await saved());
    const code = await codeFor(quoteId, "withdraw");
    await t.owner`update users set tier = 1 where id = ${ADA}`;
    expect(await confirmTransfer(deps(), ADA, { quoteId, code })).toMatchObject({
      kind: "rejected",
      code: "TIER_REQUIRED",
      message: "Sending to a crypto wallet needs Tier 2. Your balance is unchanged. Getting paid is never paused by a limit.",
    });
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await config("feature_flags", 3, { ...FLAGS, withdrawalsEnabled: false }, NOW.toISOString());
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code }))).toBe("WITHDRAWALS_OFF");
    await nothingMoved(quoteId);
    expect(screened).toEqual([]);
  });

  it("a send code does not confirm a withdrawal", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await withdrawQuote(await saved());
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code: await codeFor(quoteId, "send") }))).toBe("CODE_INVALID");
    await nothingMoved(quoteId);
  });

  it("a confirm for one kind never takes a quote of the other kind: NOT_FOUND, the code unspent", async () => {
    await credit(ADA, parseUsd("100"));
    const quoteId = await withdrawQuote(await saved());
    const code = await codeFor(quoteId, "withdraw");
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code, kind: "send" }))).toBe("NOT_FOUND");
    await nothingMoved(quoteId);
    expect(await usedCodes()).toBe(1);
    const ok = await confirmTransfer(deps(), ADA, { quoteId, code, kind: "withdraw" });
    expect(ok.kind).toBe("ok");
    // Once confirmed, a repeat through the other kind still finds nothing.
    expect(codeOf(await confirmTransfer(deps(), ADA, { quoteId, code, kind: "send" }))).toBe("NOT_FOUND");
  });
});
