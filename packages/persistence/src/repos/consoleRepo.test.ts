import { newId, usd } from "@settle/contracts";
import { depositEntry, holder, payoutCompleteEntry, payoutReserveEntry, settleFees, settleFeeWallet, userAvailable, userReserved } from "@settle/domain";
import type { AccountKind, JournalDraft } from "@settle/contracts";
import type { Repos } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const OWNER = "0192f0a0-0000-7000-8000-0000000000a1";
const NOW = new Date("2026-12-10T10:00:00Z");
/** Lagos midnight of NOW's day (UTC+1). */
const DAY_START = new Date("2026-12-09T23:00:00Z");
const HOLDER = holder("fake", "acc1", "USDC");
const M = 1_000_000n;
let bankId = "";

const KINDS: Record<string, AccountKind> = {
  [HOLDER]: "holder",
  [settleFees()]: "settle_fees",
  [settleFeeWallet()]: "settle_fee_wallet",
};
const kindOf = (key: string): AccountKind => KINDS[key] ?? (key.endsWith(":reserved") ? "user_reserved" : "user_available");

/** Posts `d`, creating its accounts; returns the entry id. Entries are append-only: they carry the real time. */
async function post(d: JournalDraft): Promise<string> {
  return t.uow.run(async (r) => {
    for (const p of d.postings) await r.ledger.ensureAccount(p.accountKey, kindOf(p.accountKey));
    return (await r.ledger.post(d)).entryId;
  });
}

let txN = 0;
/** A credited deposit to `userId` at `at`, with its journal entry; `link` marks it a send's credit or a refund. */
async function deposit(userId: string, amount: bigint, at: Date, link: { fromSettle?: boolean; payoutId?: string } = {}): Promise<{ id: string; txHash: string }> {
  const txHash = `0x${(++txN).toString(16).padStart(64, "0")}`;
  const d = depositEntry({ userId, provider: "fake", providerAccountId: "acc1", asset: "USDC", chain: "base", txHash, logIndex: 0, amount: usd(amount) });
  await post(d);
  const id = newId();
  await t.owner`insert into deposits (id, chain, tx_hash, log_index, user_id, to_address, token_contract, asset, raw_amount, amount, status, entry_key, from_settle, payout_id, created_at)
    values (${id}, 'base', ${txHash}, 0, ${userId}, '0xabc', '0xusdc', 'USDC', ${String(amount)}, ${String(amount)}, 'credited', ${d.idempotencyKey},
      ${link.fromSettle ?? false}, ${link.payoutId ?? null}, ${at})`;
  return { id, txHash };
}

async function payout(userId: string, amount: bigint, state: string, o: { at?: Date; completedAt?: Date; serial?: string } = {}): Promise<{ id: string; serial: string }> {
  const id = newId();
  const quoteId = newId();
  const at = o.at ?? NOW;
  const serial = o.serial ?? `STL-P${String(++txN).padStart(3, "0")}-0001`;
  await t.owner`insert into payout_quotes (id, user_id, bank_account_id, amount_usd, fee_bps, fee_usd, provider_rate, effective_rate, ngn_gross_kobo, fee_ngn_kobo, ngn_net_kobo, expires_at, provider_expires_at, fee_version, risk_version, limits_version, created_at)
    values (${quoteId}, ${userId}, ${bankId}, ${String(amount)}, 80, 0, '1500', '1500.00', 1, 0, 1, ${at}, ${at}, 1, 1, 1, ${at})`;
  await t.owner`insert into payouts (id, user_id, serial, quote_id, bank_account_id, bank_label, amount_usd, fee_usd, fee_bps,
      ngn_net_kobo, effective_rate, funding_mode, state, fee_version, risk_version, limits_version, created_at, updated_at, completed_at)
    values (${id}, ${userId}, ${serial}, ${quoteId}, ${bankId}, 'GTBank 6789', ${String(amount)}, 0, 80,
      100, '1500.00', 'deposit_address', ${state}, 1, 1, 1, ${at}, ${at}, ${o.completedAt ?? null})`;
  return { id, serial };
}

async function transfer(userId: string, amount: bigint, o: { providerRef?: string; serial?: string } = {}): Promise<{ id: string; serial: string }> {
  const id = newId();
  const quoteId = newId();
  const serial = o.serial ?? `STL-T${String(++txN).padStart(3, "0")}-0001`;
  await t.owner`insert into transfer_quotes (id, user_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, estimate_usd, risk_version, limits_version, flags_version, expires_at, created_at)
    values (${quoteId}, ${userId}, 'send', ${BOB}, '0xbob', ${String(amount)}, 100000, 50000, 1, 1, 1, ${NOW}, ${NOW})`;
  await t.owner`insert into transfers (id, user_id, serial, quote_id, kind, recipient_user_id, to_address, amount_usd, buffer_usd, state, provider_ref, created_at, updated_at)
    values (${id}, ${userId}, ${serial}, ${quoteId}, 'send', ${BOB}, '0xbob', ${String(amount)}, 100000, 'sent', ${o.providerRef ?? null}, ${NOW}, ${NOW})`;
  return { id, serial };
}

const run = <T>(fn: (r: Repos) => Promise<T>): Promise<T> => t.adminUow.run(fn);

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name, tier, created_at) values (${ADA}, 'ada', 'Ada Obi', 2, ${new Date("2026-12-01T10:00:00Z")}), (${BOB}, 'bob', 'Bob', 1, ${new Date("2026-12-10T09:00:00Z")})`;
  await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA}), ('phone', '+2348011112222', ${ADA})`;
  await t.uow.run((r) => r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA OBI", verified: true, now: NOW }));
  bankId = (await t.owner<{ id: string }[]>`select id from bank_accounts`)[0]?.id ?? "";
});

describe("ConsoleRepo.overview", () => {
  it("counts users and money from `since`, leaving out sends' credits and refunds", async () => {
    await deposit(ADA, 10n * M, new Date("2026-12-09T22:59:59Z")); // yesterday in Lagos
    await deposit(ADA, 20n * M, DAY_START);
    await deposit(BOB, 5n * M, NOW, { fromSettle: true });
    const p = await payout(ADA, 7n * M, "returned");
    await deposit(ADA, 7n * M, NOW, { payoutId: p.id });
    await payout(ADA, 3n * M, "completed", { completedAt: NOW });
    await payout(ADA, 4n * M, "completed", { completedAt: new Date("2026-12-09T20:00:00Z") });
    const done = await payout(ADA, 50n * M, "completed", { completedAt: NOW });
    await post(payoutReserveEntry({ payoutId: done.id, userId: ADA, amount: usd(50n * M) }));
    await post(payoutCompleteEntry({ payoutId: done.id, userId: ADA, holderKey: HOLDER, amount: usd(50n * M), feeUsd: usd(400_000n) }));

    const o = await run((r) => r.console.overview(DAY_START));
    expect(o).toEqual({ usersTotal: 2, usersToday: 1, moneyIn: usd(20n * M), cashedOut: usd(53n * M), fees: usd(400_000n), assetConversion: usd(0n) });
  });
});

describe("ConsoleRepo search", () => {
  it("finds a payout by serial or id, a send by provider ref and a deposit by hash", async () => {
    const p = await payout(ADA, 3n * M, "processing", { serial: "STL-4Q7K-2291" });
    const tr = await transfer(ADA, 2n * M, { providerRef: "osw_ref_9" });
    const d = await deposit(ADA, 1n * M, NOW);
    const bySerial = await run((r) => r.console.findBySerialOrRef("stl-4q7k-2291", 10));
    expect(bySerial.payouts).toEqual([{ id: p.id, serial: "STL-4Q7K-2291", userName: "ada", amount: usd(3n * M), state: "processing", at: NOW }]);
    expect((await run((r) => r.console.findBySerialOrRef(p.id, 10))).payouts.map((x) => x.serial)).toEqual(["STL-4Q7K-2291"]);
    expect((await run((r) => r.console.findBySerialOrRef("osw_ref_9", 10))).transfers.map((x) => x.id)).toEqual([tr.id]);
    expect((await run((r) => r.console.findBySerialOrRef(d.txHash.toUpperCase().replace("0X", "0x"), 10))).deposits.map((x) => x.id)).toEqual([d.id]);
    expect(await run((r) => r.console.findBySerialOrRef("nothing", 10))).toEqual({ receipts: [], payouts: [], transfers: [], deposits: [] });
  });

  it("matches a contact exactly, never by prefix, and finds users by username or name prefix", async () => {
    expect(await run((r) => r.console.userByContact({ kind: "email", value: "ada@example.com" }))).toEqual({ id: ADA, username: "ada", displayName: "Ada Obi", frozen: false });
    expect(await run((r) => r.console.userByContact({ kind: "email", value: "ada@example.co" }))).toBeNull();
    expect((await run((r) => r.console.usersByPrefix("AD", 10))).map((u) => u.username)).toEqual(["ada"]);
    expect((await run((r) => r.console.usersByPrefix("bo", 10))).map((u) => u.username)).toEqual(["bob"]);
    // LIKE's wildcards are literal.
    expect(await run((r) => r.console.usersByPrefix("%", 10))).toEqual([]);
  });
});

describe("ConsoleRepo.journal", () => {
  it("returns every posting of a payout_complete with its serial and person, and filters by tab and user", async () => {
    await deposit(BOB, 1n * M, NOW);
    const p = await payout(ADA, 50n * M, "completed", { completedAt: NOW, serial: "STL-AAAA-0001" });
    await post(payoutReserveEntry({ payoutId: p.id, userId: ADA, amount: usd(50n * M) }));
    const complete = await post(payoutCompleteEntry({ payoutId: p.id, userId: ADA, holderKey: HOLDER, amount: usd(50n * M), feeUsd: usd(400_000n) }));

    const line = await run((r) => r.console.journalEntry(complete));
    expect(line).toMatchObject({ entryId: complete, kind: "payout_complete", serial: "STL-AAAA-0001", userName: "ada", providerRef: null, cause: { payoutId: p.id } });
    expect([...(line?.postings ?? [])].sort((a, b) => a.accountKey.localeCompare(b.accountKey))).toEqual([
      { accountKey: HOLDER, amount: -50n * M },
      { accountKey: settleFeeWallet(), amount: 400_000n },
      { accountKey: settleFees(), amount: -400_000n },
      { accountKey: userReserved(ADA), amount: 50n * M },
    ]);

    expect((await run((r) => r.console.journal({ limit: 10 }))).map((l) => l.kind)).toEqual(["payout_complete", "payout_reserve", "deposit"]);
    expect((await run((r) => r.console.journal({ tab: "cashout", limit: 10 }))).map((l) => l.kind)).toEqual(["payout_complete", "payout_reserve"]);
    expect((await run((r) => r.console.journal({ tab: "fee", limit: 10 }))).map((l) => l.kind)).toEqual(["payout_complete"]);
    expect((await run((r) => r.console.journal({ userId: BOB, limit: 10 }))).map((l) => l.kind)).toEqual(["deposit"]);
    const [first] = await run((r) => r.console.journal({ limit: 1 }));
    const rest = await run((r) => r.console.journal({ limit: 10, before: { at: first?.at ?? NOW, id: first?.entryId ?? "" } }));
    expect(rest.map((l) => l.kind)).toEqual(["payout_reserve", "deposit"]);
    expect(userAvailable(BOB)).toBe(`user:${BOB}:available`);
  });
});

describe("ConsoleRepo.audit", () => {
  it("joins the console admin, leaves CLI rows without one, and filters by person", async () => {
    await t.adminUow.run(async (r) => {
      await r.admin.insertAdmin({ id: OWNER, email: "olu@settle.test", name: "Olu", role: "owner", status: "active", invitedBy: null, createdAt: NOW });
      await r.compliance.audit({ at: NOW, actor: "ops-cli:founder", action: "case:close", subjectId: "c1", note: "Checked by hand" });
      await r.compliance.audit({ at: new Date(NOW.getTime() + 1000), actor: `admin:${OWNER}`, adminId: OWNER, category: "TEAM", action: "admin:role", subjectId: "a2", target: "a2", before: "Support", after: "Owner", requestId: "req-1", auth: "passkey:platform", note: "Promoted" });
    });
    const all = await run((r) => r.console.audit({ limit: 10 }));
    expect(all.map((a) => [a.action, a.admin?.name ?? null])).toEqual([["admin:role", "Olu"], ["case:close", null]]);
    expect((await run((r) => r.console.audit({ by: OWNER, limit: 10 }))).map((a) => a.action)).toEqual(["admin:role"]);
    expect((await run((r) => r.console.audit({ by: "cli", limit: 10 }))).map((a) => a.action)).toEqual(["case:close"]);
    expect((await run((r) => r.console.audit({ category: "TEAM", limit: 10 }))).map((a) => a.action)).toEqual(["admin:role"]);
    expect((await run((r) => r.console.audit({ q: "CASE:", limit: 10 }))).map((a) => a.action)).toEqual(["case:close"]);
  });
});

describe("ConsoleRepo.listUsers", () => {
  it("pages newest first with available plus reserved, and filters frozen", async () => {
    await deposit(ADA, 10n * M, NOW);
    await post(payoutReserveEntry({ payoutId: newId(), userId: ADA, amount: usd(4n * M) }));
    await t.owner`update users set frozen_at = ${NOW} where id = ${BOB}`;
    const rows = await run((r) => r.console.listUsers({ limit: 10 }));
    expect(rows.map((u) => [u.username, u.frozen, u.balance])).toEqual([["bob", true, usd(0n)], ["ada", false, usd(10n * M)]]);
    expect((await run((r) => r.console.listUsers({ status: "frozen", limit: 10 }))).map((u) => u.username)).toEqual(["bob"]);
    expect((await run((r) => r.console.listUsers({ status: "active", limit: 10 }))).map((u) => u.username)).toEqual(["ada"]);
    const [b] = rows;
    expect((await run((r) => r.console.listUsers({ limit: 10, before: { at: b?.createdAt ?? NOW, id: b?.id ?? "" } }))).map((u) => u.username)).toEqual(["ada"]);
  });
});
