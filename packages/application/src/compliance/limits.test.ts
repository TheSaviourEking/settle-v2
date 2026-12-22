import { newId, parseUsd, type FeatureFlags, type LimitTiers, type Outcome, type Usd } from "@settle/contracts";
import { depositEntry, holder, userAvailable, userReserved } from "@settle/domain";
import { createFakeBanks, createFakeNotifier, createFakeOfframp, createFakeScreening, createFakeWallet, FixedClock, memoryStore } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { Logger, Repos, StepUpPurpose, UnitOfWork } from "@settle/ports";
import { randomBytes, randomInt } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { requestStepUp } from "../identity/stepUp.js";
import { confirmCashout, type ConfirmDeps } from "../payouts/confirm.js";
import { cashoutOptions } from "../payouts/options.js";
import { createQuote } from "../payouts/quote.js";
import { detailOf } from "../payouts/refusal.js";
import { confirmTransfer, type ConfirmTransferDeps } from "../transfers/confirm.js";
import { quoteSend } from "../transfers/quote.js";
import { quoteWithdraw } from "../transfers/quoteWithdraw.js";
import { checkWithdrawAddress } from "../transfers/withdrawAddresses.js";
import { limitsView, verifyHint } from "./limits.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
const DAY = 86_400_000;
const ADA_ADDR = "0x1200000000000000000000000000000000aaab34";
const BOB_ADDR = "0xb0b0000000000000000000000000000000000b0b";
const LEDGER = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
const LIMITS: LimitTiers = {
  tiers: {
    "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" },
    "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" },
    "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" },
  },
};
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const FLAGS: FeatureFlags = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };
/** A copy that does not keep money: the closing words of every limit refusal. */
const LIMIT_TAIL = /balance is unchanged\. Getting paid is never paused by a limit\.$/;

let clock: FixedClock;
let notifier: ReturnType<typeof createFakeNotifier>;
let adaBank = "";
let flagsVersion = 1;

async function config(kind: string, version: number, value: unknown, from = "1970-01-01") {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, ${from}, 'seed', 'test')`;
}
/** A new feature-flags version, in force from now. */
async function flags(over: Partial<FeatureFlags>) {
  flagsVersion += 1;
  await config("feature_flags", flagsVersion, { ...FLAGS, ...over }, NOW.toISOString());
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
  flagsVersion = 1;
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
const sendDeps = (): ConfirmTransferDeps => ({
  uow: t.uow,
  clock,
  wallet: createFakeWallet(),
  pepper: "test-pepper",
  random,
  screening: createFakeScreening({ store: memoryStore() }),
});
const cashDeps = (): ConfirmDeps => ({
  uow: t.uow,
  clock,
  banks: createFakeBanks(),
  offramp: createFakeOfframp({ store: memoryStore(), clock }),
  pepper: "test-pepper",
  random,
});

async function codeFor(subjectId: string, purpose: StepUpPurpose): Promise<string> {
  const sent = await requestStepUp({ uow: t.uow, clock, notifier, pepper: "test-pepper", random }, { userId: ADA, purpose, subjectId });
  if (sent.kind !== "ok") throw new Error("step-up request failed");
  const code = await notifier.lastCode("ada@example.com");
  if (!code) throw new Error("no code");
  return code;
}
const must = <T>(o: Outcome<T>): T => {
  if (o.kind !== "ok") throw new Error(JSON.stringify(o));
  return o.value;
};

const cashQuote = async (amount: string) => must(await createQuote(cashDeps(), ADA, { amountUsd: parseUsd(amount), bankAccountId: adaBank })).id;
const sendQuote = async (amount: string) => must(await quoteSend(sendDeps(), ADA, { username: "bob", amount: parseUsd(amount) })).quoteId;
const confirmCash = async (quoteId: string, over: Partial<ConfirmDeps> = {}) =>
  confirmCashout({ ...cashDeps(), ...over }, ADA, { quoteId, code: await codeFor(quoteId, "cash_out") });
const confirmSend = async (quoteId: string, over: Partial<ConfirmTransferDeps> = {}) =>
  confirmTransfer({ ...sendDeps(), ...over }, ADA, { quoteId, code: await codeFor(quoteId, "send"), kind: "send" });

/** A unit of work whose limit notice cannot be marked (the database refuses it). */
const noticeDown: UnitOfWork = {
  run: (fn) => t.uow.run((r) => fn({ ...r, compliance: { ...r.compliance, markLimitNotice: async () => Promise.reject(new Error("down")) } })),
};
/** A unit of work that counts the `notify.compliance` messages it is asked to enqueue. */
function countingNotices(): { uow: UnitOfWork; enqueued: () => number } {
  let n = 0;
  return {
    uow: {
      run: (fn) =>
        t.uow.run((r) =>
          fn({ ...r, outbox: { ...r.outbox, enqueue: async (m) => ((n += m.topic === "notify.compliance" ? 1 : 0), r.outbox.enqueue(m)) } }),
        ),
    },
    enqueued: () => n,
  };
}
function capturingLog(): { logger: Logger; events: string[] } {
  const events: string[] = [];
  const logger: Logger = { info: (e) => void events.push(e), warn: (e) => void events.push(e), error: (e) => void events.push(e), child: () => logger };
  return { logger, events };
}

/** An address saved a day ago, past its cooling-off. */
async function savedAddress(): Promise<string> {
  const id = newId();
  const then = new Date(NOW.getTime() - DAY);
  await t.uow.run(async (r) => {
    await r.withdrawAddresses.insertPending({ id, userId: ADA, chain: "base", address: LEDGER, label: "Cold", screenedAt: then, createdAt: then });
    await r.withdrawAddresses.activate(ADA, id, then, NOW);
  });
  return id;
}
const withdrawQuote = async (addressId: string, amount = "20") => must(await quoteWithdraw(sendDeps(), ADA, { addressId, amount: parseUsd(amount) })).quoteId;
const confirmWithdraw = async (quoteId: string) => confirmTransfer(sendDeps(), ADA, { quoteId, code: await codeFor(quoteId, "withdraw"), kind: "withdraw" });

const balances = async () =>
  t.uow.run(async (r: Repos) => {
    await r.ledger.ensureAccount(userReserved(ADA), "user_reserved");
    return { available: await r.ledger.balance(userAvailable(ADA)), reserved: await r.ledger.balance(userReserved(ADA)) };
  });
const moved = async () => {
  const [row] = await t.owner<{ p: number; x: number }[]>`select (select count(*)::int from payouts) as p, (select count(*)::int from transfers) as x`;
  return (row?.p ?? 0) + (row?.x ?? 0);
};
const limitNotices = async () => t.owner<{ user_id: string; lagos_day: string; kind: string }[]>`select user_id, lagos_day::text, kind from limit_notices`;
const complianceMail = async () => t.owner<{ key: string; payload: unknown }[]>`select key, payload from outbox where topic = 'notify.compliance'`;
const codeOf = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);
/** Stores and claims verified IDs for a user, as a past Tier 2 verification left them. */
async function holdsIds(userId: string, kinds: Array<"nin" | "bvn">) {
  await t.uow.run(async (r) => {
    for (const kind of kinds) {
      const number = kind === "nin" ? "12345678902" : "22345678901";
      await r.compliance.claimVerifiedId(kind, number, userId, NOW);
      await r.compliance.setIdNumber(userId, kind, number, NOW);
    }
  });
}

describe("verifyHint", () => {
  const hint = (tier: number, used: string, amount: string, f: Partial<FeatureFlags> = {}, missingIds: Array<"nin" | "bvn"> = []) =>
    verifyHint({ tier, limits: LIMITS, flags: { ...FLAGS, ...f }, amount: parseUsd(amount), usedToday: parseUsd(used), missingIds });

  it("names the lowest enabled higher tier that holds the amount and the day's total", () => {
    expect(hint(1, "150", "100")).toEqual({ verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" });
    // At the edges: the day's total exactly at tier 2's daily limit, and the amount exactly at its per-transaction limit.
    expect(hint(1, "1900", "100")).toEqual({ verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" });
    expect(hint(1, "0", "2000")).toEqual({ verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" });
    // One micro-USD over either, with tier 3 off: nothing.
    expect(hint(1, "1900.000001", "100")).toEqual({});
    expect(hint(1, "0", "2000.000001")).toEqual({});
    expect(hint(1, "150", "1900", { tier3Enabled: true })).toEqual({ verifyTier: "3", verifyDailyUsd: "10000000000", verifyIds: "nin,bvn" });
    expect(hint(2, "1950", "100", { tier3Enabled: true })).toEqual({ verifyTier: "3", verifyDailyUsd: "10000000000" });
  });

  it("no verify hint when no tier would allow the amount", () => {
    expect(hint(1, "9950", "100", { tier3Enabled: true })).toEqual({});
    expect(hint(1, "0", "10000.01", { tier3Enabled: true })).toEqual({});
    expect(hint(3, "10000", "1")).toEqual({});
  });

  it("the verify hint names the IDs Tier 2 asks for", () => {
    // A Tier 1 user, on a Tier 2 hint and on a Tier 3 hint alike.
    expect(hint(1, "150", "100")).toEqual({ verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" });
    expect(hint(1, "150", "1900", { tier3Enabled: true })).toEqual({ verifyTier: "3", verifyDailyUsd: "10000000000", verifyIds: "nin,bvn" });
    expect(hint(1, "150", "100", { tier2RequiresBvn: false })).toEqual({ verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin" });
    expect(hint(1, "150", "1900", { tier3Enabled: true, tier2RequiresBvn: false })).toEqual({ verifyTier: "3", verifyDailyUsd: "10000000000", verifyIds: "nin" });
    // A Tier 2 user's Tier 3 hint names no IDs.
    expect(hint(2, "1950", "100", { tier3Enabled: true })).toEqual({ verifyTier: "3", verifyDailyUsd: "10000000000" });
    // missingIds is ignored below Tier 2.
    expect(hint(1, "150", "100", {}, ["bvn"])).toEqual({ verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" });
  });

  it("a tier 2 user missing an ID gets no verify hint", () => {
    expect(hint(2, "1950", "100", { tier3Enabled: true }, ["bvn"])).toEqual({});
  });

  it("no verify hint when tier2Enabled is off, or tier3Enabled for a Tier 2 user", () => {
    expect(hint(1, "150", "100", { tier2Enabled: false, tier3Enabled: true })).toEqual({});
    expect(hint(1, "150", "1900")).toEqual({});
    expect(hint(2, "1950", "100")).toEqual({});
  });
});

describe("limits across directions", () => {
  it("a tier 1 user with no identity on file can cash out and send within limits", async () => {
    await credit(ADA, parseUsd("300"));
    expect(await t.owner`select 1 from users_kyc`).toHaveLength(0);
    const cash = await confirmCash(await cashQuote("100"));
    const send = await confirmSend(await sendQuote("50"));
    expect(cash.kind).toBe("ok");
    expect(send.kind).toBe("ok");
    expect(await moved()).toBe(2);
    // Past the limit, no ID on file is no obstacle to being told how to raise it.
    const over = await quoteSend(sendDeps(), ADA, { username: "bob", amount: parseUsd("100") });
    expect(detailOf(over)).toEqual({ remainingUsd: "50000000", verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" });
    expect(await t.owner`select 1 from users_kyc`).toHaveLength(0);
  });

  it("a limit refusal carries the next tier as a verify hint", async () => {
    await credit(ADA, parseUsd("1000"));
    const late = await sendQuote("100");
    const lateCash = await cashQuote("100");
    must(await confirmCash(await cashQuote("150")));
    const want = { remainingUsd: "50000000", verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" };
    // Quotes, both directions.
    const cashQuoted = await createQuote(cashDeps(), ADA, { amountUsd: parseUsd("100"), bankAccountId: adaBank });
    expect(cashQuoted).toMatchObject({ kind: "rejected", code: "LIMIT_EXCEEDED", message: expect.stringMatching(LIMIT_TAIL) });
    expect(detailOf(cashQuoted)).toEqual(want);
    const sendQuoted = await quoteSend(sendDeps(), ADA, { username: "bob", amount: parseUsd("100") });
    expect(sendQuoted).toMatchObject({ kind: "rejected", code: "LIMIT_EXCEEDED", message: expect.stringMatching(LIMIT_TAIL) });
    expect(detailOf(sendQuoted)).toEqual(want);
    // And the confirms of quotes taken before the cash-out, both directions.
    for (const confirmed of [await confirmSend(late), await confirmCash(lateCash)]) {
      expect(confirmed).toMatchObject({ kind: "rejected", code: "LIMIT_EXCEEDED", message: expect.stringMatching(LIMIT_TAIL) });
      expect(detailOf(confirmed)).toEqual(want);
    }
  });

  it("the hint skips a tier whose daily limit the day's total would still exceed", async () => {
    await flags({ tier3Enabled: true });
    await credit(ADA, parseUsd("3000"));
    must(await confirmCash(await cashQuote("150")));
    const said = await quoteSend(sendDeps(), ADA, { username: "bob", amount: parseUsd("1900") });
    expect(said).toMatchObject({ kind: "rejected", code: "AMOUNT_TOO_LARGE", message: expect.stringMatching(LIMIT_TAIL) });
    expect(detailOf(said)).toEqual({ verifyTier: "3", verifyDailyUsd: "10000000000", verifyIds: "nin,bvn" });
  });

  it("no verify hint when no tier would allow the amount: a cash-out over the corridor's maximum", async () => {
    await flags({ tier3Enabled: true });
    // Tier 3 would allow it, but the corridor carries at most $10,000 whatever the tier.
    await config("limit_tiers", 2, { tiers: { ...LIMITS.tiers, "3": { dailyUsd: "20000.00", perTxUsd: "20000.00", inDailyUsd: "50000.00" } } }, NOW.toISOString());
    await credit(ADA, parseUsd("20000"));
    const said = await createQuote(cashDeps(), ADA, { amountUsd: parseUsd("10000.01"), bankAccountId: adaBank });
    expect(said).toMatchObject({ kind: "rejected", code: "AMOUNT_TOO_LARGE" });
    expect(detailOf(said)?.verifyTier).toBeUndefined();
  });

  it("no verify hint when tier2Enabled is off", async () => {
    await flags({ tier2Enabled: false, tier3Enabled: true });
    await credit(ADA, parseUsd("1000"));
    must(await confirmCash(await cashQuote("150")));
    const said = await quoteSend(sendDeps(), ADA, { username: "bob", amount: parseUsd("100") });
    expect(said).toMatchObject({ kind: "rejected", code: "LIMIT_EXCEEDED" });
    expect(detailOf(said)).toEqual({ remainingUsd: "50000000" });
  });

  it("a withdrawal below Tier 2 is refused with the verify hint", async () => {
    await credit(ADA, parseUsd("100"));
    const want = { verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" };
    const quoted = await quoteWithdraw(sendDeps(), ADA, { addressId: newId(), amount: parseUsd("20") });
    expect(quoted).toMatchObject({ kind: "rejected", code: "TIER_REQUIRED", message: expect.stringMatching(LIMIT_TAIL) });
    expect(detailOf(quoted)).toEqual(want);
    const checked = await checkWithdrawAddress(sendDeps(), ADA, { address: LEDGER });
    expect(detailOf(checked)).toEqual(want);
    await flags({ tier2Enabled: false });
    expect(detailOf(await quoteWithdraw(sendDeps(), ADA, { addressId: newId(), amount: parseUsd("20") }))).toBeUndefined();
  });

  it("a Tier 2 withdrawal over its limit is hinted Tier 3 when Tier 3 is open", async () => {
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await holdsIds(ADA, ["nin", "bvn"]);
    await credit(ADA, parseUsd("100"));
    const addressId = await savedAddress();
    const over = () => quoteWithdraw(sendDeps(), ADA, { addressId, amount: parseUsd("2500") });
    expect(codeOf(await over())).toBe("AMOUNT_TOO_LARGE");
    expect(detailOf(await over())).toBeUndefined();
    await flags({ tier3Enabled: true });
    const said = await over();
    expect(said).toMatchObject({ kind: "rejected", code: "AMOUNT_TOO_LARGE", message: expect.stringMatching(LIMIT_TAIL) });
    expect(detailOf(said)).toEqual({ verifyTier: "3", verifyDailyUsd: "10000000000" });
  });

  it("a tier 2 user missing an ID gets no verify hint", async () => {
    await flags({ tier3Enabled: true });
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await holdsIds(ADA, ["nin"]);
    await credit(ADA, parseUsd("3000"));
    must(await confirmCash(await cashQuote("150")));
    const tooMuch = () => quoteSend(sendDeps(), ADA, { username: "bob", amount: parseUsd("1900") });
    const said = await tooMuch();
    expect(said).toMatchObject({ kind: "rejected", code: "LIMIT_EXCEEDED" });
    expect(detailOf(said)).toEqual({ remainingUsd: "1850000000" });
    // With both IDs the same refusal names Tier 3.
    await holdsIds(ADA, ["bvn"]);
    expect(detailOf(await tooMuch())).toEqual({ remainingUsd: "1850000000", verifyTier: "3", verifyDailyUsd: "10000000000" });
  });

  it("turning tier2RequiresBvn on lowers no one: a NIN-only Tier 2 user still sends over Tier 1 limits", async () => {
    await flags({ tier2RequiresBvn: false });
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await holdsIds(ADA, ["nin"]);
    await credit(ADA, parseUsd("1000"));
    await flags({ tier2RequiresBvn: true });
    // $500 is over Tier 1's $200 a day and within Tier 2's $2,000.
    const sent = await confirmSend(await sendQuote("500"));
    expect(sent.kind).toBe("ok");
    expect(must(await limitsView({ uow: t.uow, clock }, ADA)).tier).toBe(2);
  });

  it("limitsView names the NIN alone for Tier 2 with the flag off", async () => {
    await flags({ tier2RequiresBvn: false });
    expect(must(await limitsView({ uow: t.uow, clock }, ADA)).tiers.map((x) => x.label)).toEqual(["Bank name verified", "NIN", "ID document"]);
  });

  describe("a frozen account cannot cash out, send or withdraw", () => {
    const freeze = () => t.owner`update users set frozen_at = ${NOW} where id = ${ADA}`;
    const refusedFrozen = async (o: Outcome<unknown>) => {
      expect(o).toMatchObject({ kind: "rejected", code: "ACCOUNT_FROZEN", message: expect.stringMatching(/balance is safe/) });
      expect(detailOf(o)).toBeUndefined();
      expect(await moved()).toBe(0);
      expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
    };

    it("cash-out", async () => {
      await credit(ADA, parseUsd("100"));
      const quoteId = await cashQuote("50");
      await freeze();
      await refusedFrozen(await confirmCash(quoteId));
      await refusedFrozen(await createQuote(cashDeps(), ADA, { amountUsd: parseUsd("50"), bankAccountId: adaBank }));
      expect(must(await cashoutOptions(cashDeps(), ADA)).frozen).toBe(true);
    });

    it("send", async () => {
      await credit(ADA, parseUsd("100"));
      const quoteId = await sendQuote("50");
      await freeze();
      await refusedFrozen(await confirmSend(quoteId));
      await refusedFrozen(await quoteSend(sendDeps(), ADA, { username: "bob", amount: parseUsd("50") }));
    });

    it("withdraw", async () => {
      await t.owner`update users set tier = 2 where id = ${ADA}`;
      await credit(ADA, parseUsd("100"));
      const addressId = await savedAddress();
      const quoteId = await withdrawQuote(addressId);
      await freeze();
      await refusedFrozen(await confirmWithdraw(quoteId));
      await refusedFrozen(await quoteWithdraw(sendDeps(), ADA, { addressId, amount: parseUsd("20") }));
    });

    it("a frozen Tier 1 user who withdraws gets ACCOUNT_FROZEN, not TIER_REQUIRED", async () => {
      await t.owner`update users set tier = 2 where id = ${ADA}`;
      await credit(ADA, parseUsd("100"));
      const addressId = await savedAddress();
      const quoteId = await withdrawQuote(addressId);
      await t.owner`update users set tier = 1 where id = ${ADA}`;
      await freeze();
      await refusedFrozen(await confirmWithdraw(quoteId));
      await refusedFrozen(await quoteWithdraw(sendDeps(), ADA, { addressId, amount: parseUsd("20") }));
    });
  });

  it("a confirm after recovery is refused", async () => {
    await credit(ADA, parseUsd("100"));
    const cash = await cashQuote("50");
    const send = await sendQuote("20");
    const until = new Date(NOW.getTime() + DAY);
    // Recovery changes a contact in its own transaction, after the quotes were taken.
    await t.uow.run((r) => r.accounts.extendMoneyOutLock(ADA, until));
    for (const said of [await confirmCash(cash), await confirmSend(send)]) {
      expect(said).toMatchObject({ kind: "rejected", code: "MONEY_OUT_LOCKED" });
      expect(detailOf(said)).toEqual({ unlockAt: until.toISOString() });
    }
    expect(await moved()).toBe(0);
    expect(await balances()).toEqual({ available: parseUsd("100"), reserved: 0n });
  });

  it("a corrupt lock time still refuses the confirm", async () => {
    await credit(ADA, parseUsd("100"));
    const cash = await cashQuote("50");
    const send = await sendQuote("20");
    // 'infinity' is a valid timestamptz that no JavaScript Date can hold.
    await t.owner`update users set money_out_locked_until = 'infinity' where id = ${ADA}`;
    const profile = await t.uow.run((r) => r.accounts.getCashoutProfile(ADA));
    expect(Number.isNaN(profile?.moneyOutLockedUntil?.getTime())).toBe(true);
    const quotes = [
      await createQuote(cashDeps(), ADA, { amountUsd: parseUsd("50"), bankAccountId: adaBank }),
      await quoteSend(sendDeps(), ADA, { username: "bob", amount: parseUsd("20") }),
    ];
    for (const said of [await confirmCash(cash), await confirmSend(send), ...quotes]) {
      expect(said).toMatchObject({ kind: "rejected", code: "MONEY_OUT_LOCKED", message: "Money can't leave your account right now. Your balance is safe." });
      expect(detailOf(said)).toBeUndefined();
    }
    expect(await moved()).toBe(0);
    // The views say what the gates do: locked, with no time to show.
    expect(must(await limitsView({ uow: t.uow, clock }, ADA)).moneyOut).toEqual({ frozen: false, locked: true, lockedUntil: null });
    expect(must(await cashoutOptions(cashDeps(), ADA))).toMatchObject({ frozen: false, locked: true, moneyOutLockedUntil: null });
  });

  it("reaching the daily limit sends one limit_reached a day", async () => {
    await credit(ADA, parseUsd("1000"));
    // The first confirm reaches tier 1's $200.
    must(await confirmCash(await cashQuote("200")));
    expect(await limitNotices()).toEqual([{ user_id: ADA, lagos_day: "2026-11-19", kind: "reached" }]);
    // The limit is raised to $300 a day; a second confirm reaches that too, the same day.
    await config("limit_tiers", 2, { tiers: { ...LIMITS.tiers, "1": { ...LIMITS.tiers["1"], dailyUsd: "300.00" } } }, NOW.toISOString());
    const late = await sendQuote("10");
    must(await confirmSend(await sendQuote("100")));
    // And one refusal.
    expect(codeOf(await confirmSend(late))).toBe("LIMIT_EXCEEDED");
    expect(await limitNotices()).toHaveLength(1);
    expect(await complianceMail()).toEqual([{ key: `limit_reached:${ADA}:2026-11-19`, payload: { template: "limit_reached", userId: ADA, day: "2026-11-19", limit: "reached" } }]);
  });

  it("a refused confirm still records the limit notice", async () => {
    await credit(ADA, parseUsd("1000"));
    const late = await sendQuote("100");
    must(await confirmCash(await cashQuote("150")));
    expect(await limitNotices()).toHaveLength(0);
    expect(codeOf(await confirmSend(late))).toBe("LIMIT_EXCEEDED");
    expect(await limitNotices()).toEqual([{ user_id: ADA, lagos_day: "2026-11-19", kind: "reached" }]);
    // $150 of $200 moved: the refused send would have gone over, and the notice records that.
    expect((await complianceMail()).map((m) => m.payload)).toMatchObject([{ limit: "over" }]);
  });

  it.each(["cash-out", "send"] as const)("a lost limit notice is recorded by a retried %s confirm, once", async (kind) => {
    await credit(ADA, parseUsd("1000"));
    const quoteId = kind === "cash-out" ? await cashQuote("200") : await sendQuote("200");
    const confirm = kind === "cash-out" ? confirmCash : confirmSend;
    const { logger, events } = capturingLog();
    // The confirm commits; its notice does not.
    const first = await confirm(quoteId, { uow: noticeDown, logger });
    expect(first.kind).toBe("ok");
    expect(await moved()).toBe(1);
    expect(events).toContain("limits.notice_failed");
    expect(await limitNotices()).toEqual([]);
    // The person taps again: the same answer, and the notice is made good.
    expect(await confirm(quoteId)).toEqual(first);
    expect(await limitNotices()).toHaveLength(1);
    expect(await complianceMail()).toHaveLength(1);
    // Once marked, no confirm enqueues it again.
    const counted = countingNotices();
    expect(await confirm(quoteId, { uow: counted.uow })).toEqual(first);
    expect(counted.enqueued()).toBe(0);
    expect(await complianceMail()).toHaveLength(1);
  });

  it("a quote refused for the limit records the notice, once a day", async () => {
    await credit(ADA, parseUsd("1000"));
    must(await confirmCash(await cashQuote("150")));
    expect(await limitNotices()).toHaveLength(0);
    expect(codeOf(await createQuote(cashDeps(), ADA, { amountUsd: parseUsd("100"), bankAccountId: adaBank }))).toBe("LIMIT_EXCEEDED");
    expect(await limitNotices()).toEqual([{ user_id: ADA, lagos_day: "2026-11-19", kind: "reached" }]);
    expect(codeOf(await quoteSend(sendDeps(), ADA, { username: "bob", amount: parseUsd("100") }))).toBe("LIMIT_EXCEEDED");
    expect(await complianceMail()).toHaveLength(1);
  });

  it("a send quote refused for the limit records the notice", async () => {
    await credit(ADA, parseUsd("1000"));
    must(await confirmCash(await cashQuote("150")));
    expect(codeOf(await quoteSend(sendDeps(), ADA, { username: "bob", amount: parseUsd("100") }))).toBe("LIMIT_EXCEEDED");
    expect(await complianceMail()).toEqual([{ key: `limit_reached:${ADA}:2026-11-19`, payload: { template: "limit_reached", userId: ADA, day: "2026-11-19", limit: "over" } }]);
  });

  it("a confirm at 23:10Z reaches the limit of the next Lagos day", async () => {
    clock = new FixedClock(new Date("2026-11-19T23:10:00Z"));
    await credit(ADA, parseUsd("1000"));
    must(await confirmCash(await cashQuote("200")));
    expect(await limitNotices()).toEqual([{ user_id: ADA, lagos_day: "2026-11-20", kind: "reached" }]);
    expect((await complianceMail()).map((m) => m.key)).toEqual([`limit_reached:${ADA}:2026-11-20`]);
  });

  it("limitsView shows remaining and the next tier", async () => {
    await credit(ADA, parseUsd("1000"));
    must(await confirmCash(await cashQuote("150")));
    expect(must(await limitsView({ uow: t.uow, clock }, ADA))).toEqual({
      tier: 1,
      out: { dailyUsd: "200000000", perTxUsd: "200000000", usedTodayUsd: "150000000", remainingUsd: "50000000", resetsAt: "2026-11-19T23:00:00.000Z" },
      tiers: [
        { tier: 1, dailyUsd: "200000000", label: "Bank name verified" },
        { tier: 2, dailyUsd: "2000000000", label: "NIN and BVN" },
        { tier: 3, dailyUsd: "10000000000", label: "ID document" },
      ],
      next: { tier: 2, dailyUsd: "2000000000" },
      moneyOut: { frozen: false, locked: false, lockedUntil: null },
    });
    const until = new Date(NOW.getTime() + DAY);
    await t.uow.run((r) => r.accounts.extendMoneyOutLock(ADA, until));
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    expect(must(await limitsView({ uow: t.uow, clock }, ADA))).toMatchObject({
      tier: 2,
      out: { dailyUsd: "2000000000", remainingUsd: "1850000000" },
      next: null,
      moneyOut: { frozen: false, locked: true, lockedUntil: until.toISOString() },
    });
    expect(must(await cashoutOptions(cashDeps(), ADA))).toMatchObject({ frozen: false, locked: true, moneyOutLockedUntil: until });
    // A freeze wins over the lock, as at the gates.
    await t.owner`update users set frozen_at = ${NOW} where id = ${ADA}`;
    expect(must(await limitsView({ uow: t.uow, clock }, ADA)).moneyOut).toEqual({ frozen: true, locked: false, lockedUntil: null });
    expect(must(await cashoutOptions(cashDeps(), ADA))).toMatchObject({ frozen: true, locked: false, moneyOutLockedUntil: null });
    expect(codeOf(await limitsView({ uow: t.uow, clock }, BOB.replace(/2$/, "9")))).toBe("NOT_FOUND");
  });
});
