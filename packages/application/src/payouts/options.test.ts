import { ok, parseUsd, unknown, usd } from "@settle/contracts";
import { createFakeBanks, createFakeOfframp, FixedClock, memoryStore } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { BankDirectory } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { cashoutOptions, type CashoutDeps, type CashoutOptions } from "./options.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const NOW = new Date("2026-11-19T10:00:00Z");

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name, wallet_status) values (${ADA}, 'ada', 'Ada', 'ready')`;
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO", verified: true, now: NOW }));
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "999", accountNumber: "0222233334", accountName: "ADA TWO", verified: true, now: NOW }));
  const rows = [
    ["fee_schedule", { cashoutFeeBps: 80 }],
    ["limit_tiers", { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } }],
    ["risk_settings", { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 }],
    ["feature_flags", { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true }],
  ] as const;
  for (const [kind, value] of rows) {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values (${kind}, 1, ${t.owner.json(value)}, '1970-01-01', 'seed', 'initial default')`;
  }
});

const clock = new FixedClock(NOW);
const deps = (over: Partial<CashoutDeps> = {}): CashoutDeps => ({
  uow: t.uow,
  clock,
  banks: createFakeBanks(),
  offramp: createFakeOfframp({ store: memoryStore(), clock }),
  ...over,
});
async function options(d = deps()): Promise<CashoutOptions> {
  const r = await cashoutOptions(d, ADA);
  if (r.kind !== "ok") throw new Error(JSON.stringify(r));
  return r.value;
}

describe("cashoutOptions", () => {
  it("returns the accounts with bank names, the tier's limits as they stand today, and the fee", async () => {
    const o = await options();
    expect(o.bankAccounts.map((a) => [a.bankName, a.last4, a.accountName])).toEqual([["GTBank", "6789", "ADA OKONKWO"], ["999", "3334", "ADA TWO"]]);
    expect(o).toMatchObject({
      tier: 1,
      dailyUsd: parseUsd("200"),
      usedTodayUsd: usd(0n),
      remainingUsd: parseUsd("200"),
      minUsd: parseUsd("1"),
      feeBps: 80,
      paused: false,
      moneyOutLockedUntil: null,
    });
  });

  it("options never contains an account number", async () => {
    const o = await options();
    const text = JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    // Ids are random UUIDs whose digits can run to ten by chance: mask them before looking for a number.
    const masked = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>");
    expect(masked).not.toMatch(/\d{10}/);
    expect(text).not.toContain("0123456789");
    expect(text).not.toContain("0222233334");
    expect(Object.keys(o.bankAccounts[0] ?? {}).sort()).toEqual(["accountName", "bankName", "id", "last4"]);
  });

  it("falls back to the bank code when the directory fails, either way, and caches nothing", async () => {
    let calls = 0;
    const down: BankDirectory = { ...createFakeBanks(), banks: async () => (++calls === 1 ? unknown("down") : ok([{ code: "058", name: "GTBank" }])) };
    expect((await options(deps({ banks: down }))).bankAccounts[0]?.bankName).toBe("058");
    expect((await options(deps({ banks: down }))).bankAccounts[0]?.bankName).toBe("GTBank");
    const throws: BankDirectory = { ...createFakeBanks(), banks: async () => { throw new Error("boom"); } };
    expect((await options(deps({ banks: throws }))).bankAccounts[0]?.bankName).toBe("058");
  });

  it("shows today's use and what remains, counting Lagos days and not failed or returned payouts", async () => {
    const bank = (await t.owner<{ id: string }[]>`select id from bank_accounts order by created_at, id limit 1`)[0]?.id ?? "";
    const row = async (n: number, state: string, amount: bigint, at: string) => {
      const qid = `0192f0a0-0000-7000-8000-00000000010${n}`;
      await t.owner`insert into payout_quotes (id, user_id, bank_account_id, amount_usd, fee_bps, fee_usd, provider_rate, effective_rate, ngn_gross_kobo, fee_ngn_kobo, ngn_net_kobo, expires_at, provider_expires_at, fee_version, risk_version, limits_version, created_at)
        values (${qid}, ${ADA}, ${bank}, ${String(amount)}, 80, 0, '1416.74', '1416.74', 100, 0, 100, ${at}, ${at}, 1, 1, 1, ${at})`;
      await t.owner`insert into payouts (id, user_id, serial, quote_id, bank_account_id, bank_label, amount_usd, fee_usd, fee_bps, ngn_net_kobo, effective_rate, funding_mode, state, fee_version, risk_version, limits_version, created_at, updated_at)
        values (${`0192f0a0-0000-7000-8000-00000000020${n}`}, ${ADA}, ${`S${n}`}, ${qid}, ${bank}, 'x', ${String(amount)}, 0, 80, 100, '1416.74', 'deposit_address', ${state}, 1, 1, 1, ${at}, ${at})`;
    };
    await row(1, "completed", 60_000_000n, "2026-11-19T08:00:00Z");
    await row(2, "processing", 15_000_000n, "2026-11-19T09:00:00Z");
    await row(3, "failed", 40_000_000n, "2026-11-19T09:30:00Z");
    await row(4, "completed", 90_000_000n, "2026-11-18T22:00:00Z"); // before Lagos midnight
    const o = await options();
    expect(o.usedTodayUsd).toBe(parseUsd("75"));
    expect(o.remainingUsd).toBe(parseUsd("125"));
  });

  it("reports the pause, and the money-out lock only while it is in force", async () => {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('feature_flags', 2, '{"payoutsPaused": true, "offrampFromAccount": false, "sendsPaused": false, "withdrawalsEnabled": false, "tier2Enabled": true, "tier3Enabled": false, "recoveryEnabled": true, "tier2RequiresBvn": true}', '2026-11-01', 'ada', 'pause')`;
    const until = new Date(NOW.getTime() + 3_600_000);
    await t.owner`update users set money_out_locked_until = ${until} where id = ${ADA}`;
    expect(await options()).toMatchObject({ paused: true, locked: true, moneyOutLockedUntil: until });
    await t.owner`update users set money_out_locked_until = ${new Date(NOW.getTime() - 1)} where id = ${ADA}`;
    expect(await options()).toMatchObject({ locked: false, moneyOutLockedUntil: null });
  });

  it("uses the user's tier", async () => {
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    expect(await options()).toMatchObject({ tier: 2, dailyUsd: parseUsd("2000") });
  });

  it("an unknown user is NOT_FOUND", async () => {
    const r = await cashoutOptions(deps(), "0192f0a0-0000-7000-8000-0000000000ff");
    expect(r).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
  });
});
