import { newId, ngn, PAYOUT_STATES, usd, type PayoutState } from "@settle/contracts";
import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { displayStatus, getPayout } from "./read.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
let bankId = "";

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob')`;
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA", verified: true, now: NOW }));
  bankId = (await t.owner<{ id: string }[]>`select id from bank_accounts`)[0]?.id ?? "";
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values ('risk_settings', 1, ${t.owner.json(RISK)}, '1970-01-01', 'seed', 'test')`;
});

/** A payout as the app writes it, then moved (by the owner) to `state` with provider details filled in. */
async function payout(state: PayoutState, over: { createdAt?: Date; completedAt?: Date | null; serial?: string } = {}) {
  const createdAt = over.createdAt ?? NOW;
  const quoteId = newId();
  const id = newId();
  const serial = over.serial ?? `STL-ABCD-${String(Math.floor(Math.random() * 10000)).padStart(4, "0")}`;
  await t.uow.run(async (r) => {
    await r.payouts.insertQuote({
      id: quoteId, userId: ADA, bankAccountId: bankId, amountUsd: usd(50_000_000n), feeBps: 80, feeUsd: usd(400_000n),
      providerRate: "1416.74", effectiveRate: "1416.74", ngnGrossKobo: ngn(7_083_700n), feeNgnKobo: ngn(56_670n), ngnNetKobo: ngn(7_027_030n),
      expiresAt: new Date(createdAt.getTime() + 60_000), providerExpiresAt: new Date(createdAt.getTime() + 60_000),
      feeVersion: 1, riskVersion: 1, limitsVersion: 1, createdAt,
    });
    await r.payouts.insert({
      id, userId: ADA, serial, quoteId, bankAccountId: bankId, bankLabel: "GTBank ···6789", amountUsd: usd(50_000_000n), feeUsd: usd(400_000n),
      feeBps: 80, ngnNetKobo: ngn(7_027_030n), effectiveRate: "1416.74", fundingMode: "deposit_address", feeVersion: 1, riskVersion: 1, limitsVersion: 1, createdAt,
    });
  });
  await t.owner`update payouts set state = ${state}, provider_status = 'processing', deposit_address = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    transfer_ref = 'tr_secret', transfer_tx_hash = '0xfeed', failure_reason = 'provider said no', ngn_out_kobo = 7027030,
    completed_at = ${over.completedAt ?? null} where id = ${id}`;
  return { id, serial };
}

describe("getPayout", () => {
  it("returns the person's view by id or serial", async () => {
    const clock = new FixedClock(new Date(NOW.getTime() + 90_000));
    const done = new Date(NOW.getTime() + 75_000);
    const p = await payout("completed", { completedAt: done, serial: "STL-4Q7K-2291" });
    const byId = await getPayout({ uow: t.uow, clock }, ADA, p.id);
    if (byId.kind !== "ok") throw new Error(JSON.stringify(byId));
    expect(byId.value).toEqual({
      id: p.id,
      serial: "STL-4Q7K-2291",
      state: "arrived",
      amountUsd: usd(50_000_000n),
      feeUsd: usd(400_000n),
      effectiveRate: "1416.74",
      ngnNet: ngn(7_027_030n),
      ngnOut: ngn(7_027_030n),
      bank: "GTBank ···6789",
      createdAt: NOW,
      completedAt: done,
      seconds: 75,
    });
    expect(await getPayout({ uow: t.uow, clock }, ADA, "stl-4q7k-2291")).toEqual(byId);
  });

  it("getPayout never exposes the deposit address or provider status", async () => {
    const clock = new FixedClock(NOW);
    const p = await payout("funding");
    const r = await getPayout({ uow: t.uow, clock }, ADA, p.id);
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    const text = JSON.stringify(r.value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
    for (const secret of ["0xdeadbeef", "processing", "tr_secret", "0xfeed", "provider said no", "deposit", "funding", bankId, "quote"]) {
      expect(text).not.toContain(secret);
    }
    expect(Object.keys(r.value).sort()).toEqual(
      ["amountUsd", "bank", "completedAt", "createdAt", "effectiveRate", "feeUsd", "id", "ngnNet", "ngnOut", "seconds", "serial", "state"],
    );
  });

  it("another user's payout, an unknown id and a malformed key are NOT_FOUND", async () => {
    const clock = new FixedClock(NOW);
    const p = await payout("reserved");
    for (const [user, key] of [[BOB, p.id], [BOB, p.serial], [ADA, newId()], [ADA, "nope"], [ADA, "STL-ZZZZ-0000"]] as const) {
      expect(await getPayout({ uow: t.uow, clock }, user, key)).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    }
  });

  it("a moving payout is on_its_way until slowNoticeSeconds have passed, then delayed", async () => {
    const p = await payout("processing");
    const at = (s: number) => new FixedClock(new Date(NOW.getTime() + s * 1000));
    expect(await getPayout({ uow: t.uow, clock: at(120) }, ADA, p.id)).toMatchObject({ kind: "ok", value: { state: "on_its_way", seconds: 120 } });
    expect(await getPayout({ uow: t.uow, clock: at(121) }, ADA, p.id)).toMatchObject({ kind: "ok", value: { state: "delayed", seconds: 121 } });
  });
});

describe("displayStatus", () => {
  it("maps every internal state", () => {
    const fresh = Object.fromEntries(PAYOUT_STATES.map((s) => [s, displayStatus(s, false)]));
    expect(fresh).toEqual({
      reserved: "on_its_way",
      initiated: "on_its_way",
      funding: "on_its_way",
      funding_unknown: "on_its_way",
      funded: "on_its_way",
      processing: "on_its_way",
      completed: "arrived",
      failed: "back_in_balance",
      returning: "coming_back",
      returned: "back_in_balance",
      needs_review: "checking",
    });
    const slow = Object.fromEntries(PAYOUT_STATES.map((s) => [s, displayStatus(s, true)]));
    expect(slow).toEqual({ ...fresh, reserved: "delayed", initiated: "delayed", funding: "delayed", funding_unknown: "delayed", funded: "delayed", processing: "delayed" });
  });
});
