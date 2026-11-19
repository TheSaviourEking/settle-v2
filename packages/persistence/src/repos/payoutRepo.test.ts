import { PAYOUT_STATES, ngn, newId, usd } from "@settle/contracts";
import type { PayoutQuoteRecord } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
let bankId = "";

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob')`;
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO", verified: true, now: NOW }));
  const [row] = await t.owner<{ id: string }[]>`select id from bank_accounts`;
  bankId = row?.id ?? "";
});

const quote = (over: Partial<PayoutQuoteRecord> = {}): PayoutQuoteRecord => ({
  id: newId(),
  userId: ADA,
  bankAccountId: bankId,
  amountUsd: usd(50_000_000n),
  feeBps: 80,
  feeUsd: usd(400_000n),
  providerRate: "1416.74",
  effectiveRate: "1416.74",
  ngnGrossKobo: ngn(7_083_700n),
  feeNgnKobo: ngn(56_670n),
  ngnNetKobo: ngn(7_027_030n),
  expiresAt: new Date(NOW.getTime() + 60_000),
  providerExpiresAt: new Date(NOW.getTime() + 60_000),
  feeVersion: 1,
  riskVersion: 1,
  limitsVersion: 1,
  createdAt: NOW,
  ...over,
});

/** A payout row for `usedToday`, written by the owner (the app role gets its writes from Task 9's repo). */
async function payout(userId: string, amountUsd: bigint, state: string, createdAt: Date): Promise<void> {
  const q = quote({ userId, amountUsd: usd(amountUsd), feeUsd: usd(0n), bankAccountId: bankId });
  await t.uow.run((r) => r.payouts.insertQuote(q));
  await t.owner`insert into payouts (id, user_id, serial, quote_id, bank_account_id, bank_label, amount_usd, fee_usd, fee_bps,
      ngn_net_kobo, effective_rate, funding_mode, state, fee_version, risk_version, limits_version, created_at, updated_at)
    values (${newId()}, ${userId}, ${`S-${q.id}`}, ${q.id}, ${bankId}, 'GTBank 6789', ${String(amountUsd)}, 0, 80,
      100, '1416.74', 'deposit_address', ${state}, 1, 1, 1, ${createdAt}, ${createdAt})`;
}

describe("payouts.usedToday", () => {
  const since = new Date("2026-11-18T23:00:00Z");
  it("sums the user's payouts since the cut-off, counting every state except failed and returned", async () => {
    for (const s of PAYOUT_STATES) await payout(ADA, 1_000_000n, s, new Date("2026-11-19T09:00:00Z"));
    // Nine states count (11 minus failed and returned).
    expect(await t.uow.run((r) => r.payouts.usedToday(ADA, since))).toBe(usd(9_000_000n));
  });
  it("ignores payouts before the cut-off (the boundary itself counts), and other users", async () => {
    await payout(ADA, 5_000_000n, "completed", new Date("2026-11-18T22:59:59.999Z"));
    await payout(ADA, 7_000_000n, "completed", since);
    await payout(BOB, 11_000_000n, "completed", new Date("2026-11-19T09:00:00Z"));
    expect(await t.uow.run((r) => r.payouts.usedToday(ADA, since))).toBe(usd(7_000_000n));
    expect(await t.uow.run((r) => r.payouts.usedToday(BOB, since))).toBe(usd(11_000_000n));
  });
  it("is zero with no payouts", async () => {
    expect(await t.uow.run((r) => r.payouts.usedToday(ADA, since))).toBe(usd(0n));
  });
});

describe("payout quotes", () => {
  it("stores every figure exactly and leaves used_at empty", async () => {
    const q = quote();
    await t.uow.run((r) => r.payouts.insertQuote(q));
    const [row] = await t.owner<Record<string, unknown>[]>`select * from payout_quotes where id = ${q.id}`;
    expect(row).toMatchObject({
      user_id: ADA,
      bank_account_id: bankId,
      amount_usd: "50000000",
      fee_bps: 80,
      fee_usd: "400000",
      provider_rate: "1416.74",
      effective_rate: "1416.74",
      ngn_gross_kobo: "7083700",
      fee_ngn_kobo: "56670",
      ngn_net_kobo: "7027030",
      fee_version: 1,
      risk_version: 1,
      limits_version: 1,
      used_at: null,
    });
    expect(row?.["expires_at"]).toEqual(q.expiresAt);
    expect(row?.["provider_expires_at"]).toEqual(q.providerExpiresAt);
  });
  it("refuses a quote that outlives the provider's, or a bad amount", async () => {
    await expect(t.uow.run((r) => r.payouts.insertQuote(quote({ expiresAt: new Date(NOW.getTime() + 120_000) })))).rejects.toThrow();
    await expect(t.uow.run((r) => r.payouts.insertQuote(quote({ amountUsd: usd(0n) })))).rejects.toThrow();
  });
});

describe("migration 0017 shape", () => {
  it("the payouts and payout_events state checks list exactly PAYOUT_STATES", async () => {
    const defs = await t.owner<{ def: string }[]>`
      select pg_get_constraintdef(oid) as def from pg_constraint
      where conrelid in ('payouts'::regclass, 'payout_events'::regclass) and contype = 'c' and pg_get_constraintdef(oid) ~ 'state'`;
    const checks = defs.filter((d) => /reserved/.test(d.def));
    expect(checks).toHaveLength(3); // payouts.state, payout_events.from_state, payout_events.to_state
    for (const { def } of checks) {
      const listed = [...def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort();
      expect(listed).toEqual([...PAYOUT_STATES].sort());
    }
  });
  it("payout_events is append-only, even for the owner", async () => {
    await payout(ADA, 1_000_000n, "reserved", NOW);
    const [p] = await t.owner<{ id: string }[]>`select id from payouts`;
    await t.owner`insert into payout_events (id, payout_id, at, from_state, to_state, event) values (${newId()}, ${p?.id ?? ""}, ${NOW}, null, 'reserved', '{}'::jsonb)`;
    await expect(t.owner`update payout_events set to_state = 'failed'`).rejects.toThrow(/append-only/);
    await expect(t.owner`delete from payout_events`).rejects.toThrow(/append-only/);
  });
  it("the app role cannot rewrite what a payout or quote is, only how it progresses", async () => {
    await payout(ADA, 1_000_000n, "reserved", NOW);
    const asApp = (col: string) => t.db.$client.unsafe(`update payouts set ${col} = ${col}`);
    await expect(asApp("amount_usd")).rejects.toThrow(/permission denied/);
    await expect(asApp("user_id")).rejects.toThrow(/permission denied/);
    await expect(asApp("quote_id")).rejects.toThrow(/permission denied/);
    await expect(asApp("fee_bps")).rejects.toThrow(/permission denied/);
    await expect(asApp("state")).resolves.toBeDefined();
    await expect(t.db.$client.unsafe("update payout_quotes set amount_usd = amount_usd")).rejects.toThrow(/permission denied/);
    await expect(t.db.$client.unsafe("update payout_quotes set used_at = used_at")).resolves.toBeDefined();
    await expect(t.db.$client.unsafe("delete from payouts")).rejects.toThrow(/permission denied/);
    await expect(t.db.$client.unsafe("update deposits set payout_id = payout_id")).resolves.toBeDefined();
    await expect(t.db.$client.unsafe("update deposits set amount = amount")).rejects.toThrow(/permission denied/);
  });
});
