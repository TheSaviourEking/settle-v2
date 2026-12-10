import { PAYOUT_STATES, formatNgn, formatUsd, ngn, ok, parseUsd, unknown, type Usd } from "@settle/contracts";
import { depositEntry, holder, userAvailable } from "@settle/domain";
import { createFakeBanks, createFakeOfframp, FixedClock, memoryStore } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { OfframpProvider } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { createUnitOfWork } from "@settle/persistence";
import { createQuote, type Quote } from "./quote.js";
import { detailOf } from "./refusal.js";
import type { CashoutDeps } from "./options.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
let adaBank = "";
let bobBank = "";

const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };

async function seedConfig(over: Partial<Record<"fee_schedule" | "limit_tiers" | "risk_settings" | "feature_flags", unknown>> = {}) {
  const rows = {
    fee_schedule: { cashoutFeeBps: 80 },
    limit_tiers: LIMITS,
    risk_settings: RISK,
    feature_flags: { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true },
    ...over,
  };
  for (const [kind, value] of Object.entries(rows)) {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values (${kind}, 1, ${t.owner.json(value as never)}, '1970-01-01', 'seed', 'initial default')`;
  }
}

async function credit(userId: string, amount: Usd, tx = "a") {
  await t.uow.run(async (r) => {
    await r.ledger.ensureAccount(holder("fake", "acct", "USDC"), "holder");
    await r.ledger.ensureAccount(userAvailable(userId), "user_available");
    await r.ledger.post(
      depositEntry({ userId, provider: "fake", providerAccountId: "acct", asset: "USDC", chain: "base", txHash: `0x${tx.repeat(64)}`, logIndex: 0, amount }),
    );
  });
}

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name, wallet_status) values (${ADA}, 'ada', 'Ada', 'ready'), (${BOB}, 'bob', 'Bob', 'ready')`;
  for (const [id, n] of [[ADA, "0123456789"], [BOB, "0987654321"]] as const) {
    await t.uow.run((r) => r.accounts.insertBankAccount({ userId: id, bankCode: "058", accountNumber: n, accountName: "NAME", verified: true, now: NOW }));
  }
  adaBank = (await t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${ADA}`)[0]?.id ?? "";
  bobBank = (await t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${BOB}`)[0]?.id ?? "";
  await seedConfig();
  await credit(ADA, parseUsd("1000"));
});

const clock = new FixedClock(NOW);
const deps = (over: Partial<CashoutDeps> = {}): CashoutDeps => ({
  uow: t.uow,
  clock,
  banks: createFakeBanks(),
  offramp: createFakeOfframp({ store: memoryStore(), clock }),
  ...over,
});
const quote = (amount: string, d = deps(), bank = adaBank) => createQuote(d, ADA, { amountUsd: parseUsd(amount), bankAccountId: bank });
const refusal = (o: Awaited<ReturnType<typeof quote>>) => (o.kind === "rejected" ? o.code : o.kind);
const good = (o: Awaited<ReturnType<typeof quote>>): Quote => {
  if (o.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(o)}`);
  return o.value;
};

describe("createQuote", () => {
  it("quoting never opens the account number (a cipher that throws on open still quotes)", async () => {
    const noOpen = { seal: () => "x", index: () => "x", last4: () => "0000", open: () => { throw new Error("opened an account number"); } };
    const log = { info: () => {}, warn: () => {}, error: () => {}, child: () => log };
    const uow = createUnitOfWork(t.db, { cipher: noOpen, log });
    const q = good(await quote("50", deps({ uow })));
    expect(q.bank.last4).toBe("6789");
  });

  it("quote for $50 at 80 bps shows ₦70,837.00, fee ₦566.70, gets ₦70,270.30 (the fake rate)", async () => {
    const q = good(await quote("50"));
    expect(formatUsd(q.amountUsd)).toBe("$50.00");
    expect(formatUsd(q.feeUsd)).toBe("$0.40");
    expect(q.feeBps).toBe(80);
    expect(q.effectiveRate).toBe("1416.74");
    expect(formatNgn(q.ngnGross)).toBe("₦70,837.00");
    expect(formatNgn(q.feeNgn)).toBe("₦566.70");
    expect(formatNgn(q.ngnNet)).toBe("₦70,270.30");
    expect(q.ngnGross).toBe(q.ngnNet + q.feeNgn);
    expect(q.bank).toEqual({ name: "GTBank", last4: "6789" });
    expect(q.expiresAt).toEqual(new Date(NOW.getTime() + 60_000));
  });

  it("stores the locked quote with its figures and the config versions it was decided under", async () => {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('fee_schedule', 2, '{"cashoutFeeBps": 100}', '2026-11-01', 'ada', 'raise')`;
    const q = good(await quote("50"));
    const [row] = await t.owner<Record<string, unknown>[]>`select * from payout_quotes where id = ${q.id}`;
    expect(row).toMatchObject({
      user_id: ADA,
      bank_account_id: adaBank,
      amount_usd: "50000000",
      fee_bps: 100,
      fee_usd: "500000",
      provider_rate: "1416.74",
      ngn_net_kobo: String(q.ngnNet),
      ngn_gross_kobo: String(q.ngnGross),
      fee_ngn_kobo: String(q.feeNgn),
      fee_version: 2,
      risk_version: 1,
      limits_version: 1,
      used_at: null,
    });
  });

  it("quote expires at the earlier of ttl and provider expiry", async () => {
    // Provider expiry earlier than the 60 s ttl.
    const fake = createFakeOfframp({ store: memoryStore(), clock });
    const soon = new Date(NOW.getTime() + 20_000);
    const early: OfframpProvider = { ...fake, manifest: fake.manifest, quote: async (i) => {
      const r = await fake.quote(i);
      return r.kind === "ok" ? ok({ ...r.value, expiresAt: soon }) : r;
    } };
    const a = good(await quote("50", deps({ offramp: early })));
    expect(a.expiresAt).toEqual(soon);
    const [rowA] = await t.owner<{ expires_at: Date; provider_expires_at: Date }[]>`select expires_at, provider_expires_at from payout_quotes where id = ${a.id}`;
    expect(rowA?.expires_at).toEqual(soon);
    expect(rowA?.provider_expires_at).toEqual(soon);
    // ttl earlier than the provider's.
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('risk_settings', 2, ${t.owner.json({ ...RISK, quoteTtlSeconds: 10 })}, '2026-11-01', 'ada', 'shorter')`;
    const b = good(await quote("50"));
    expect(b.expiresAt).toEqual(new Date(NOW.getTime() + 10_000));
    const [rowB] = await t.owner<{ expires_at: Date; provider_expires_at: Date }[]>`select expires_at, provider_expires_at from payout_quotes where id = ${b.id}`;
    expect(rowB?.expires_at).toEqual(new Date(NOW.getTime() + 10_000));
    expect(rowB?.provider_expires_at).toEqual(new Date(NOW.getTime() + 60_000));
  });

  it("paused flag refuses quotes", async () => {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('feature_flags', 2, '{"payoutsPaused": true, "offrampFromAccount": false, "sendsPaused": false, "withdrawalsEnabled": false, "tier2Enabled": true, "tier3Enabled": false, "recoveryEnabled": true, "tier2RequiresBvn": true}', '2026-11-01', 'ada', 'pause')`;
    expect(refusal(await quote("50"))).toBe("PAYOUTS_PAUSED");
    expect(await t.owner`select 1 from payout_quotes`).toHaveLength(0);
  });

  it("another user's bank account is BANK_ACCOUNT_NOT_FOUND, as is a malformed or unknown id", async () => {
    expect(refusal(await quote("50", deps(), bobBank))).toBe("BANK_ACCOUNT_NOT_FOUND");
    expect(refusal(await quote("50", deps(), "not-a-uuid"))).toBe("BANK_ACCOUNT_NOT_FOUND");
    expect(refusal(await quote("50", deps(), "0192f0a0-0000-7000-8000-0000000000ff"))).toBe("BANK_ACCOUNT_NOT_FOUND");
  });

  it("MONEY_OUT_LOCKED while the lock is in the future, with the unlock time; an expired lock does nothing", async () => {
    const until = new Date(NOW.getTime() + 3_600_000);
    await t.owner`update users set money_out_locked_until = ${until} where id = ${ADA}`;
    const r = await quote("50");
    expect(refusal(r)).toBe("MONEY_OUT_LOCKED");
    expect(detailOf(r)).toEqual({ unlockAt: until.toISOString() });
    await t.owner`update users set money_out_locked_until = ${new Date(NOW.getTime() - 1)} where id = ${ADA}`;
    expect(refusal(await quote("50"))).toBe("ok");
  });

  it("WALLET_NOT_READY unless the wallet is ready", async () => {
    await t.owner`update users set wallet_status = 'pending' where id = ${ADA}`;
    expect(refusal(await quote("50"))).toBe("WALLET_NOT_READY");
  });

  it("applies the limit codes, with what remains of today's limit", async () => {
    expect(refusal(await quote("0.5"))).toBe("AMOUNT_TOO_SMALL");
    expect(detailOf(await quote("0.5"))).toEqual({ minUsd: "1000000" });
    expect(refusal(await quote("200.01"))).toBe("AMOUNT_TOO_LARGE");
    expect(refusal(await quote("200"))).toBe("ok");
    // Today's use: a $150 payout (a failed one is ignored).
    const q = good(await quote("150"));
    await insertPayout(ADA, q.id, "completed", 150_000_000n, new Date("2026-11-19T09:00:00Z"));
    const over = await quote("100");
    expect(refusal(over)).toBe("LIMIT_EXCEEDED");
    // The D20 verify hint rides along: Tier 2 would hold the day.
    expect(detailOf(over)).toEqual({ remainingUsd: "50000000", verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" });
    expect(over.kind === "rejected" && over.message).toContain("today's limit for money out");
    expect(refusal(await quote("50"))).toBe("ok");
  });

  it("yesterday's payouts (Lagos day) and failed ones do not count", async () => {
    const q1 = good(await quote("150"));
    const q2 = good(await quote("150"));
    // Lagos midnight is 23:00 UTC, so 22:59 UTC on the 18th is the previous Lagos day.
    await insertPayout(ADA, q1.id, "completed", 150_000_000n, new Date("2026-11-18T22:59:00Z"));
    await insertPayout(ADA, q2.id, "failed", 150_000_000n, new Date("2026-11-19T09:00:00Z"));
    expect(refusal(await quote("200"))).toBe("ok");
  });

  it("INSUFFICIENT_BALANCE when the amount is over what is available", async () => {
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    expect(refusal(await quote("1500"))).toBe("INSUFFICIENT_BALANCE");
  });

  it("an `unknown` or a refusal from the provider stores nothing and is reported without provider text", async () => {
    const fake = createFakeOfframp({ store: memoryStore(), clock });
    const flaky = { ...fake, manifest: fake.manifest, quote: async () => unknown<never>("socket hang up secret-detail") } as OfframpProvider;
    const r = await quote("50", deps({ offramp: flaky }));
    expect(r).toEqual({ kind: "rejected", code: "PROVIDER_UNAVAILABLE", message: expect.not.stringContaining("secret") });
    const refused = { ...fake, manifest: fake.manifest, quote: async () => ({ kind: "rejected" as const, code: "X", message: "secret-detail" }) } as OfframpProvider;
    const r2 = await quote("50", deps({ offramp: refused }));
    expect(JSON.stringify(r2)).not.toContain("secret");
    expect(refusal(r2)).toBe("PROVIDER_REJECTED");
    expect(await t.owner`select 1 from payout_quotes`).toHaveLength(0);
  });

  it("a provider quote that is already expired is not stored", async () => {
    const fake = createFakeOfframp({ store: memoryStore(), clock });
    const stale = { ...fake, manifest: fake.manifest, quote: async (i) => {
      const r = await fake.quote(i);
      return r.kind === "ok" ? ok({ ...r.value, expiresAt: new Date(NOW.getTime() - 1) }) : r;
    } } as OfframpProvider;
    expect(refusal(await quote("50", deps({ offramp: stale })))).toBe("PROVIDER_UNAVAILABLE");
    expect(await t.owner`select 1 from payout_quotes`).toHaveLength(0);
  });

  it("uses the provider's own naira, however it computed them (the fee is shown, not subtracted again)", async () => {
    const fake = createFakeOfframp({ store: memoryStore(), clock });
    const fixed = { ...fake, manifest: fake.manifest, quote: async (i) => {
      const r = await fake.quote(i);
      return r.kind === "ok" ? ok({ ...r.value, ngnOut: ngn(7_000_000n) }) : r;
    } } as OfframpProvider;
    const q = good(await quote("50", deps({ offramp: fixed })));
    expect(q.ngnNet).toBe(7_000_000n);
    expect(q.ngnGross).toBe(q.ngnNet + q.feeNgn);
  });
});

async function insertPayout(userId: string, quoteId: string, state: string, amount: bigint, createdAt: Date) {
  expect(PAYOUT_STATES as readonly string[]).toContain(state);
  await t.owner`insert into payouts (id, user_id, serial, quote_id, bank_account_id, bank_label, amount_usd, fee_usd, fee_bps,
      ngn_net_kobo, effective_rate, funding_mode, state, fee_version, risk_version, limits_version, created_at, updated_at)
    values (${`0192f0a0-0000-7000-8000-${quoteId.slice(-12)}`}, ${userId}, ${`S-${quoteId}`}, ${quoteId}, ${adaBank}, 'GTBank 6789',
      ${String(amount)}, 0, 80, 100, '1416.74', 'deposit_address', ${state}, 1, 1, 1, ${createdAt}, ${createdAt})`;
}
