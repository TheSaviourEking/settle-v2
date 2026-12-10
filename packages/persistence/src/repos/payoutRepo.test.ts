import { PAYOUT_STATES, ngn, newId, usd } from "@settle/contracts";
import type { NewPayout, PayoutPatch, PayoutQuoteRecord } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { depositEntry, holder, userAvailable } from "@settle/domain";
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

const newPayout = (q: PayoutQuoteRecord, over: Partial<NewPayout> = {}): NewPayout => ({
  id: newId(),
  userId: q.userId,
  serial: `STL-ABCD-${String(Math.floor(Math.random() * 10000)).padStart(4, "0")}`,
  quoteId: q.id,
  bankAccountId: q.bankAccountId,
  bankLabel: "GTBank ···6789",
  amountUsd: q.amountUsd,
  feeUsd: q.feeUsd,
  feeBps: q.feeBps,
  ngnNetKobo: q.ngnNetKobo,
  effectiveRate: q.effectiveRate,
  fundingMode: "deposit_address",
  feeVersion: 1,
  riskVersion: 1,
  limitsVersion: 1,
  createdAt: NOW,
  ...over,
});

/** A quote and its payout, written through the app role's repo. */
async function inserted(over: Partial<NewPayout> = {}, q = quote()): Promise<NewPayout> {
  const p = newPayout(q, over);
  await t.uow.run(async (r) => {
    await r.payouts.insertQuote(q);
    expect(await r.payouts.insert(p)).toBe(true);
  });
  return p;
}

describe("payouts: insert and reads", () => {
  it("inserts a reserved payout at version 0 with the caller's time, and its first event", async () => {
    const p = await inserted();
    const got = await t.uow.run((r) => r.payouts.get(p.id));
    expect(got).toMatchObject({ ...p, state: "reserved", stateVersion: 0, providerStatus: null, depositAddress: null, ngnOutKobo: null, updatedAt: NOW, completedAt: null });
    expect(await t.owner`select from_state, to_state, at from payout_events where payout_id = ${p.id}`).toEqual([{ from_state: null, to_state: "reserved", at: NOW }]);
  });

  it("a serial collision is false (the caller draws another) and writes nothing", async () => {
    const a = await inserted();
    const q = quote();
    await t.uow.run(async (r) => {
      await r.payouts.insertQuote(q);
      expect(await r.payouts.insert(newPayout(q, { serial: a.serial }))).toBe(false);
      // The transaction stays usable.
      expect(await r.payouts.insert(newPayout(q))).toBe(true);
    });
    expect(await t.owner`select 1 from payouts`).toHaveLength(2);
  });

  it("getForUser, getBySerial and findByQuote only see the user's own payout", async () => {
    const p = await inserted();
    expect((await t.uow.run((r) => r.payouts.getForUser(ADA, p.id)))?.id).toBe(p.id);
    expect((await t.uow.run((r) => r.payouts.getBySerial(ADA, p.serial)))?.id).toBe(p.id);
    expect((await t.uow.run((r) => r.payouts.findByQuote(ADA, p.quoteId)))?.id).toBe(p.id);
    expect(await t.uow.run((r) => r.payouts.getForUser(BOB, p.id))).toBeNull();
    expect(await t.uow.run((r) => r.payouts.getBySerial(BOB, p.serial))).toBeNull();
    expect(await t.uow.run((r) => r.payouts.findByQuote(BOB, p.quoteId))).toBeNull();
    expect(await t.uow.run((r) => r.payouts.get(newId()))).toBeNull();
  });

  it("getQuote is the user's own quote with its used time; markQuoteUsed works once", async () => {
    const q = quote();
    await t.uow.run((r) => r.payouts.insertQuote(q));
    expect(await t.uow.run((r) => r.payouts.getQuote(ADA, q.id))).toEqual({ ...q, usedAt: null });
    expect(await t.uow.run((r) => r.payouts.getQuote(BOB, q.id))).toBeNull();
    expect(await t.uow.run((r) => r.payouts.markQuoteUsed(q.id, NOW))).toBe(true);
    expect(await t.uow.run((r) => r.payouts.markQuoteUsed(q.id, NOW))).toBe(false);
    expect((await t.uow.run((r) => r.payouts.getQuote(ADA, q.id)))?.usedAt).toEqual(NOW);
  });
});

describe("payouts.advance", () => {
  const later = new Date(NOW.getTime() + 5_000);
  it("moves the payout from the expected version, bumps the version and appends the event", async () => {
    const p = await inserted();
    const moved = await t.uow.run((r) =>
      r.payouts.advance(p.id, 0, { state: "initiated", depositAddress: "0xabc", initiatedAt: later }, { at: later, data: { t: "initiated" } }),
    );
    expect(moved).toBe(true);
    expect(await t.uow.run((r) => r.payouts.get(p.id))).toMatchObject({ state: "initiated", stateVersion: 1, depositAddress: "0xabc", initiatedAt: later, updatedAt: later });
    expect(await t.owner`select from_state, to_state, at, event from payout_events where payout_id = ${p.id} order by at`).toEqual([
      { from_state: null, to_state: "reserved", at: NOW, event: { t: "reserved" } },
      { from_state: "reserved", to_state: "initiated", at: later, event: { t: "initiated" } },
    ]);
  });

  it("a stale version is false and changes nothing", async () => {
    const p = await inserted();
    expect(await t.uow.run((r) => r.payouts.advance(p.id, 0, { state: "initiated" }, { at: later, data: {} }))).toBe(true);
    expect(await t.uow.run((r) => r.payouts.advance(p.id, 0, { state: "failed" }, { at: later, data: {} }))).toBe(false);
    expect((await t.uow.run((r) => r.payouts.get(p.id)))?.state).toBe("initiated");
    expect(await t.owner`select 1 from payout_events where payout_id = ${p.id}`).toHaveLength(2);
  });

  it("a patch without a state keeps it and still records the event", async () => {
    const p = await inserted();
    expect(await t.uow.run((r) => r.payouts.advance(p.id, 0, { slowNotifiedAt: later }, { at: later, data: { t: "slow" } }))).toBe(true);
    expect(await t.uow.run((r) => r.payouts.get(p.id))).toMatchObject({ state: "reserved", stateVersion: 1, slowNotifiedAt: later });
    expect((await t.owner<{ from_state: string; to_state: string }[]>`select from_state, to_state from payout_events where event->>'t' = 'slow'`)[0]).toEqual({ from_state: "reserved", to_state: "reserved" });
  });

  it("two racing advances from the same version: exactly one wins", async () => {
    const p = await inserted();
    const results = await Promise.all([
      t.uow.run((r) => r.payouts.advance(p.id, 0, { state: "initiated" }, { at: later, data: {} })),
      t.uow.run((r) => r.payouts.advance(p.id, 0, { state: "failed" }, { at: later, data: {} })),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await t.uow.run((r) => r.payouts.get(p.id)))?.stateVersion).toBe(1);
  });
});

const UNSEEN = { exact: ["funding_unseen"], prefixes: [] };
const WATCHED = { exact: ["funding_unseen"], prefixes: ["transfer_rejected:"] };

describe("payouts.listActive, oldestReturning, listForActivity", () => {
  it("listActive returns payouts in the given states, least recently updated first, up to the limit", async () => {
    const a = await inserted({ createdAt: new Date(NOW.getTime() + 2_000) });
    const b = await inserted({ createdAt: NOW });
    const c = await inserted();
    await t.uow.run((r) => r.payouts.advance(c.id, 0, { state: "completed" }, { at: NOW, data: {} }));
    expect((await t.uow.run((r) => r.payouts.listActive(["reserved", "initiated"], 10))).map((p) => p.id)).toEqual([b.id, a.id]);
    expect((await t.uow.run((r) => r.payouts.listActive(["reserved"], 1))).map((p) => p.id)).toEqual([b.id]);
  });

  it("oldestReturning is the user's oldest returning payout", async () => {
    const a = await inserted({ createdAt: new Date(NOW.getTime() + 1_000) });
    const b = await inserted({ createdAt: NOW });
    expect(await t.uow.run((r) => r.payouts.oldestReturning(ADA))).toBeNull();
    for (const p of [a, b]) await t.uow.run((r) => r.payouts.advance(p.id, 0, { state: "returning" }, { at: NOW, data: {} }));
    expect((await t.uow.run((r) => r.payouts.oldestReturning(ADA)))?.id).toBe(b.id);
    expect(await t.uow.run((r) => r.payouts.oldestReturning(BOB))).toBeNull();
  });

  it("listForActivity pages like receipts: newest first, or ascending after a cursor", async () => {
    const a = await inserted({ serial: "STL-AAAA-0001", createdAt: NOW });
    const b = await inserted({ serial: "STL-AAAA-0002", createdAt: NOW });
    const c = await inserted({ serial: "STL-AAAA-0003", createdAt: new Date(NOW.getTime() + 1_000) });
    const all = await t.uow.run((r) => r.payouts.listForActivity(ADA, { limit: 10 }));
    expect(all.map((i) => i.serial)).toEqual([c.serial, b.serial, a.serial]);
    expect(all[0]).toEqual({ serial: c.serial, amount: c.amountUsd, bankLabel: "GTBank ···6789", state: "reserved", createdAt: c.createdAt });
    const after = await t.uow.run((r) => r.payouts.listForActivity(ADA, { after: { at: NOW, serial: a.serial }, limit: 10 }));
    expect(after.map((i) => i.serial)).toEqual([b.serial, c.serial]);
    expect(await t.uow.run((r) => r.payouts.listForActivity(BOB, { limit: 10 }))).toEqual([]);
  });
});

describe("deposits.payout_id is set once", () => {
  it("can be set from null, never re-pointed or cleared, even by the owner", async () => {
    const p1 = await inserted();
    const p2 = await inserted();
    const dep = newId();
    await t.owner`insert into deposits (id, chain, tx_hash, log_index, user_id, to_address, token_contract, raw_amount, status)
      values (${dep}, 'base', ${`0x${"b".repeat(64)}`}, 0, ${ADA}, '0xabc', '0xtoken', 1, 'unsupported')`;
    await t.db.$client`update deposits set payout_id = ${p1.id} where id = ${dep}`;
    // Writing the same value again is harmless.
    await t.db.$client`update deposits set payout_id = ${p1.id} where id = ${dep}`;
    await expect(t.db.$client`update deposits set payout_id = ${p2.id} where id = ${dep}`).rejects.toThrow(/set once/);
    await expect(t.db.$client`update deposits set payout_id = null where id = ${dep}`).rejects.toThrow(/set once/);
    await expect(t.owner`update deposits set payout_id = ${p2.id} where id = ${dep}`).rejects.toThrow(/set once/);
    expect(await t.owner`select payout_id from deposits`).toEqual([{ payout_id: p1.id }]);
  });
});

describe("payouts: Task 11 sweeps", () => {
  const at = (s: number) => new Date(NOW.getTime() + s * 1000);
  const move = (id: string, from: number, patch: PayoutPatch, when: Date) =>
    t.uow.run((r) => r.payouts.advance(id, from, patch, { at: when, data: { t: "test" } }));

  it("listActive pages after a cursor, so a full batch of unchanged payouts cannot starve the rest", async () => {
    const a = await inserted();
    const b = await inserted();
    const c = await inserted();
    const first = await t.uow.run((r) => r.payouts.listActive(["reserved"], 2));
    expect(first).toHaveLength(2);
    const last = first[1];
    if (!last) throw new Error("no page");
    const rest = await t.uow.run((r) => r.payouts.listActive(["reserved"], 2, { updatedAt: last.updatedAt, id: last.id }));
    expect([...first, ...rest].map((p) => p.id).sort()).toEqual([a.id, b.id, c.id].sort());
  });

  it("listSlow: open, never told, old enough; markSlowNotified works once without moving the payout", async () => {
    const old = await inserted({ createdAt: NOW });
    const young = await inserted({ createdAt: at(200) });
    const done = await inserted({ createdAt: NOW });
    const back = await inserted({ createdAt: NOW });
    await move(done.id, 0, { state: "completed" }, NOW);
    await move(back.id, 0, { state: "returning" }, NOW);
    expect((await t.uow.run((r) => r.payouts.listSlow(at(120), 10))).map((p) => p.id)).toEqual([old.id]);
    expect(await t.uow.run((r) => r.payouts.markSlowNotified(old.id, at(121)))).toBe(true);
    expect(await t.uow.run((r) => r.payouts.markSlowNotified(old.id, at(122)))).toBe(false);
    expect(await t.uow.run((r) => r.payouts.get(old.id))).toMatchObject({ slowNotifiedAt: at(121), stateVersion: 0, updatedAt: NOW });
    expect(await t.uow.run((r) => r.payouts.listSlow(at(1000), 10))).toEqual([expect.objectContaining({ id: young.id })]);
  });

  it("listStuck: in the state since before the cut-off and not yet flagged in it; markReviewFlagged once per state", async () => {
    const p = await inserted();
    await move(p.id, 0, { state: "funding_unknown" }, NOW);
    // A same-state write later (a provider status change) does not reset when it entered the state.
    await move(p.id, 1, { providerStatus: "awaiting_deposit" }, at(100_000));
    expect(await t.uow.run((r) => r.payouts.listStuck("funding_unknown", at(-1), 10))).toEqual([]);
    expect((await t.uow.run((r) => r.payouts.listStuck("funding_unknown", at(48 * 3600), 10))).map((x) => x.id)).toEqual([p.id]);
    expect(await t.uow.run((r) => r.payouts.markReviewFlagged(p.id, "returning", at(1)))).toBe(false); // not in that state
    expect(await t.uow.run((r) => r.payouts.markReviewFlagged(p.id, "funding_unknown", at(1)))).toBe(true);
    expect(await t.uow.run((r) => r.payouts.markReviewFlagged(p.id, "funding_unknown", at(2)))).toBe(false);
    expect(await t.uow.run((r) => r.payouts.listStuck("funding_unknown", at(48 * 3600), 10))).toEqual([]);
    expect(await t.uow.run((r) => r.payouts.get(p.id))).toMatchObject({ stateVersion: 2, state: "funding_unknown" });
    // A later state is flagged on its own.
    await move(p.id, 2, { state: "returning" }, at(10));
    expect((await t.uow.run((r) => r.payouts.listStuck("returning", at(48 * 3600), 10))).map((x) => x.id)).toEqual([p.id]);
  });

  it("listFrozenHeld: reserved or initiated, owner frozen, in the state since before the cut-off, not yet flagged in it", async () => {
    const reserved = await inserted();
    const initiated = await inserted();
    const funded = await inserted();
    await move(initiated.id, 0, { state: "initiated" }, at(10));
    await move(funded.id, 0, { state: "funded" }, NOW);
    const list = (cut: Date) => t.uow.run(async (r) => (await r.payouts.listFrozenHeld(cut, 10)).map((x) => x.id).sort());
    // Nobody frozen, or only someone else: nothing.
    expect(await list(at(7200))).toEqual([]);
    await t.owner`update users set frozen_at = ${NOW} where id = ${BOB}`;
    expect(await list(at(7200))).toEqual([]);
    await t.owner`update users set frozen_at = ${NOW} where id = ${ADA}`;
    expect(await list(at(5))).toEqual([reserved.id]);
    expect(await list(at(7200))).toEqual([reserved.id, initiated.id].sort());
    // Flagged once in its state, it is not listed again; a lock alone (not frozen) is not listed.
    expect(await t.uow.run((r) => r.payouts.markReviewFlagged(reserved.id, "reserved", at(20)))).toBe(true);
    expect(await list(at(7200))).toEqual([initiated.id]);
    await t.owner`update users set frozen_at = null, money_out_locked_until = ${at(99_999)} where id = ${ADA}`;
    expect(await list(at(7200))).toEqual([]);
  });

  it("listFailedSince and setLateScanFrom (never backwards)", async () => {
    const watched = await inserted();
    const other = await inserted();
    const stale = await inserted();
    await move(watched.id, 0, { state: "failed", failureReason: "funding_unseen" }, at(10));
    await move(other.id, 0, { state: "failed", failureReason: "drift" }, at(10));
    await move(stale.id, 0, { state: "failed", failureReason: "funding_unseen" }, NOW);
    const rejected = await inserted();
    const lookalike = await inserted();
    await move(rejected.id, 0, { state: "failed", failureReason: "transfer_rejected:TRANSFER_REFUSED" }, at(11));
    await move(lookalike.id, 0, { state: "failed", failureReason: "transfer-rejected:X" }, at(11)); // `_` is no wildcard
    expect((await t.uow.run((r) => r.payouts.listFailedSince(UNSEEN, at(5), 10))).map((p) => p.id)).toEqual([watched.id]);
    expect((await t.uow.run((r) => r.payouts.listFailedSince(WATCHED, at(5), 10))).map((p) => p.id)).toEqual([watched.id, rejected.id]);
    expect((await t.uow.run((r) => r.payouts.get(watched.id)))?.lateScanFromBlock).toBeNull();
    await t.uow.run((r) => r.payouts.setLateScanFrom(watched.id, 500n));
    await t.uow.run((r) => r.payouts.setLateScanFrom(watched.id, 400n));
    expect(await t.uow.run((r) => r.payouts.get(watched.id))).toMatchObject({ lateScanFromBlock: 500n, stateVersion: 1 });
  });
});

describe("deposits: refunds that landed first", () => {
  /** A credited deposit, with its journal entry, written through the app role's repos. */
  const dep = async (over: { amount?: bigint; createdAt?: Date } = {}) => {
    const id = newId();
    const txHash = `0x${id.replace(/-/g, "").padEnd(64, "0")}`;
    const amount = usd(over.amount ?? 50_000_000n);
    const entry = depositEntry({ userId: ADA, provider: "fake", providerAccountId: "acct", asset: "USDC", chain: "base", txHash, logIndex: 0, amount });
    await t.uow.run(async (r) => {
      await r.ledger.ensureAccount(holder("fake", "acct", "USDC"), "holder");
      await r.ledger.ensureAccount(userAvailable(ADA), "user_available");
      await r.deposits.insertDeposit({
        id, chain: "base", txHash, logIndex: 0, userId: ADA, toAddress: "0xabc", tokenContract: "0xtoken", asset: "USDC", rawAmount: amount, amount,
        status: "credited", entryKey: entry.idempotencyKey, createdAt: over.createdAt ?? NOW,
      });
      await r.ledger.post(entry);
    });
    return id;
  };

  it("findUnlinkedRefund: oldest unlinked credited base USDC deposit after the time, of at least the amount; linkPayout once", async () => {
    const later = new Date(NOW.getTime() + 1_000);
    await dep({ createdAt: NOW }); // not after
    await dep({ createdAt: later, amount: 49_999_999n }); // too small
    const want = await dep({ createdAt: new Date(NOW.getTime() + 2_000) });
    await dep({ createdAt: new Date(NOW.getTime() + 3_000) });
    const found = await t.uow.run((r) => r.deposits.findUnlinkedRefund(ADA, NOW, usd(50_000_000n)));
    expect(found).toEqual({ id: want, amount: usd(50_000_000n) });
    expect(await t.uow.run((r) => r.deposits.findUnlinkedRefund(BOB, NOW, usd(1n)))).toBeNull();
    const p = await inserted();
    expect(await t.uow.run((r) => r.deposits.payoutOf(want))).toBeNull();
    const wantTx = `0x${want.replace(/-/g, "").padEnd(64, "0")}`;
    expect(await t.uow.run((r) => r.deposits.receivedCredit("base", wantTx, 0))).toMatchObject({ id: want });
    expect(await t.uow.run((r) => r.deposits.linkPayout(want, p.id))).toBe(true);
    expect(await t.uow.run((r) => r.deposits.linkPayout(want, p.id))).toBe(false);
    expect(await t.uow.run((r) => r.deposits.payoutOf(want))).toBe(p.id);
    // A refund linked to its payout is no money received: receivedCredit skips it (D8).
    expect(await t.uow.run((r) => r.deposits.receivedCredit("base", wantTx, 0))).toBeNull();
    expect((await t.uow.run((r) => r.deposits.findUnlinkedRefund(ADA, NOW, usd(50_000_000n))))?.id).not.toBe(want);
  });

  it("listFailedSince pages after a cursor", async () => {
    const a = await inserted();
    const b = await inserted();
    for (const p of [a, b]) await t.uow.run((r) => r.payouts.advance(p.id, 0, { state: "failed", failureReason: "funding_unseen" }, { at: NOW, data: {} }));
    const [first] = await t.uow.run((r) => r.payouts.listFailedSince(UNSEEN, NOW, 1));
    if (!first) throw new Error("none");
    const rest = await t.uow.run((r) => r.payouts.listFailedSince(UNSEEN, NOW, 1, { updatedAt: first.updatedAt, id: first.id }));
    expect([first.id, ...rest.map((p) => p.id)].sort()).toEqual([a.id, b.id].sort());
  });
});
