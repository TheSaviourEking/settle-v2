import { newId, ngn, parseUsd, usd, type Usd } from "@settle/contracts";
import { createFakeChain, FixedClock, type FakeChain } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { Logger, RandomSource } from "@settle/ports";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { handleDepositHint, type DepositDeps } from "../deposits/recordDeposit.js";
import { createIntent } from "../links/intents.js";
import { getReceipt, listActivity } from "./receipts.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const ADA_ADDR = "0xab12ab12ab12ab12ab12ab12ab12ab12ab12ab12";
const BOB_ADDR = "0xcd34cd34cd34cd34cd34cd34cd34cd34cd34cd34";
const NOW = new Date("2026-11-16T10:00:00Z");
const random: RandomSource = {
  bytes: (n) => new Uint8Array(randomBytes(n)),
  digits: (n) => Array.from(randomBytes(n), (b) => String(b % 10)).join(""),
};

let chain: FakeChain;
let clock: FixedClock;
beforeEach(async () => {
  chain = createFakeChain();
  clock = new FixedClock(NOW);
  await t.owner`insert into users (id, username, display_name, wallet_status) values
    (${ADA}, 'ada', 'Ada Okonkwo', 'ready'), (${BOB}, 'bob', 'Bob', 'ready')`;
  await t.uow.run((r) =>
    r.accounts.insertBankAccount({ userId: ADA, bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO", verified: true, now: NOW }),
  );
  await t.owner`insert into wallet_accounts (id, user_id, provider, provider_account_id) values
    ('0192f0a0-0000-7000-8000-0000000000a1', ${ADA}, 'fake', 'acct-ada'),
    ('0192f0a0-0000-7000-8000-0000000000a2', ${BOB}, 'fake', 'acct-bob')`;
  await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values
    ('base', ${ADA_ADDR}, ${ADA}, 'acct-ada'), ('base', ${BOB_ADDR}, ${BOB}, 'acct-bob')`;
  await t.owner`insert into ledger_accounts (key, kind, normal_side) values
    (${`user:${ADA}:available`}, 'user_available', 'credit'), (${`user:${BOB}:available`}, 'user_available', 'credit'),
    ('holder:fake:acct-ada:USDC', 'holder', 'debit'), ('holder:fake:acct-bob:USDC', 'holder', 'debit')`;
});

const quietLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quietLog };
const deps = (): DepositDeps => ({ uow: t.uow, clock, observer: chain, random, payable: [{ chain: "base", asset: "USDC" }], log: quietLog, reporter: { capture: () => {}, message: () => {} } });

/** Credits a confirmed transfer and returns its receipt serial. */
async function credit(to: string, amount: Usd): Promise<string> {
  const e = await chain.emit({ to, amount });
  await chain.confirm(e.txHash, 12);
  expect(await handleDepositHint(deps(), { chain: "base", txHash: e.txHash, firstSeenAt: clock.now() })).toBe("credited");
  const [r] = await t.owner<{ serial: string }[]>`
    select r.serial from receipts r join deposits d on d.id = r.deposit_id where d.tx_hash = ${e.txHash}`;
  if (!r) throw new Error("no receipt");
  return r.serial;
}

describe("getReceipt", () => {
  it("receipt exposes no internal ids or bank details", async () => {
    const intentDeps = { uow: t.uow, clock, payable: [{ chain: "base" as const, asset: "USDC" as const }] };
    await createIntent(intentDeps, { username: "ada", payerName: "Hans Becker", amount: parseUsd("25") });
    const serial = await credit(ADA_ADDR, parseUsd("25"));
    const r = await getReceipt({ uow: t.uow }, serial);
    expect(r).not.toBeNull();
    expect(Object.keys(r ?? {}).sort()).toEqual(["amount", "createdAt", "payerName", "recipient", "serial"]);
    expect(Object.keys(r?.recipient ?? {}).sort()).toEqual(["displayName", "username"]);
    expect(r).toEqual({
      serial,
      amount: parseUsd("25"),
      payerName: "Hans Becker",
      recipient: { username: "ada", displayName: "Ada Okonkwo" },
      createdAt: NOW,
    });
    const text = JSON.stringify(r, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
    for (const secret of [ADA, ADA_ADDR, "acct-ada", "0123456789", "ADA OKONKWO", "058", "0x"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("payer name is null when nothing matched", async () => {
    const serial = await credit(ADA_ADDR, parseUsd("3"));
    expect((await getReceipt({ uow: t.uow }, serial))?.payerName).toBeNull();
  });

  it("is null for unknown or malformed serials, and accepts lower case", async () => {
    const serial = await credit(ADA_ADDR, parseUsd("3"));
    expect(await getReceipt({ uow: t.uow }, "STL-0000-0000")).toBeNull();
    expect(await getReceipt({ uow: t.uow }, "garbage")).toBeNull();
    expect(await getReceipt({ uow: t.uow }, `${serial}' or '1'='1`)).toBeNull();
    expect((await getReceipt({ uow: t.uow }, serial.toLowerCase()))?.serial).toBe(serial);
  });
});

describe("listActivity", () => {
  it("lists the user's credited deposits newest first, filtered by after", async () => {
    const first = await credit(ADA_ADDR, parseUsd("1"));
    clock.advance(60_000);
    await credit(BOB_ADDR, parseUsd("9")); // someone else's
    const unsupported = await chain.emit({ to: ADA_ADDR, amount: parseUsd("4"), tokenContract: `0x${"ab".repeat(20)}` });
    await chain.confirm(unsupported.txHash, 12);
    await handleDepositHint(deps(), { chain: "base", txHash: unsupported.txHash, firstSeenAt: clock.now() });
    clock.advance(60_000);
    const second = await credit(ADA_ADDR, parseUsd("2"));

    const all = await listActivity({ uow: t.uow }, ADA);
    expect(all).toEqual([
      { kind: "received", serial: second, amount: parseUsd("2"), payerName: null, label: null, status: null, createdAt: new Date(NOW.getTime() + 120_000) },
      { kind: "received", serial: first, amount: parseUsd("1"), payerName: null, label: null, status: null, createdAt: NOW },
    ]);
    for (const item of all) expect(Object.keys(item).sort()).toEqual(["amount", "createdAt", "kind", "label", "payerName", "serial", "status"]);
    expect((await listActivity({ uow: t.uow }, ADA, { at: NOW, serial: first })).map((i) => i.serial)).toEqual([second]);
    expect(await listActivity({ uow: t.uow }, ADA, { at: new Date(NOW.getTime() + 120_000), serial: second })).toEqual([]);
    expect((await listActivity({ uow: t.uow }, BOB)).map((i) => i.amount)).toEqual([parseUsd("9")]);
  });

  it("pages forward from a cursor oldest first, so syncing never skips items", async () => {
    const cursor = clock.now();
    clock.advance(1000);
    for (let i = 0; i < 101; i++) {
      await credit(ADA_ADDR, parseUsd(String(i + 1)));
      clock.advance(1000);
    }
    const page1 = await listActivity({ uow: t.uow }, ADA, { at: cursor, serial: "STL-ZZZZ-9999" });
    expect(page1).toHaveLength(100);
    expect(page1.map((x) => x.amount)).toEqual(Array.from({ length: 100 }, (_, i) => parseUsd(String(i + 1))));
    const last = page1[99];
    if (!last) throw new Error("short page");
    const page2 = await listActivity({ uow: t.uow }, ADA, { at: last.createdAt, serial: last.serial });
    expect(page2.map((x) => x.amount)).toEqual([parseUsd("101")]);
    // Without a cursor: newest first, capped.
    const latest = await listActivity({ uow: t.uow }, ADA);
    expect(latest).toHaveLength(100);
    expect(latest[0]?.amount).toBe(parseUsd("101"));
  }, 120_000);

  it("pages through receipts that share a created_at exactly once each", async () => {
    // Three transfers in one tx to the same user: credited with one `now`, so one created_at.
    const txHash = `0x${randomBytes(32).toString("hex")}`;
    for (const [i, amount] of ["1", "2", "3"].entries()) {
      await chain.emit({ to: ADA_ADDR, amount: parseUsd(amount), txHash, logIndex: i, blockNumber: 5n });
    }
    await chain.confirm(txHash, 12);
    expect(await handleDepositHint(deps(), { chain: "base", txHash, firstSeenAt: clock.now() })).toBe("credited");
    const all = await t.owner<{ serial: string; created_at: Date }[]>`select serial, created_at from receipts order by serial`;
    expect(all).toHaveLength(3);
    expect(new Set(all.map((r) => r.created_at.getTime())).size).toBe(1);

    const start = { at: new Date(NOW.getTime() - 1), serial: "STL-0000-0000" };
    const page1 = await listActivity({ uow: t.uow }, ADA, start, 2);
    expect(page1).toHaveLength(2);
    const last = page1[1];
    if (!last) throw new Error("short page");
    const page2 = await listActivity({ uow: t.uow }, ADA, { at: last.createdAt, serial: last.serial }, 2);
    expect([...page1, ...page2].map((i) => i.serial)).toEqual(all.map((r) => r.serial)); // ascending (created_at, serial)
    // Newest first without a cursor: (created_at DESC, serial DESC).
    expect((await listActivity({ uow: t.uow }, ADA, undefined, 2)).map((i) => i.serial)).toEqual(all.map((r) => r.serial).reverse().slice(0, 2));
    // The page size is capped at ACTIVITY_LIMIT.
    expect(await listActivity({ uow: t.uow }, ADA, start, 1000)).toHaveLength(3);
    await expect(listActivity({ uow: t.uow }, ADA, start, 0)).rejects.toThrow(RangeError);
  });

  it("includes the user's cash-outs as 'Cash out to {bank} ···{last4}', merged by time and paged with the same cursor", async () => {
    const r1 = await credit(ADA_ADDR, parseUsd("100"));
    clock.advance(60_000);
    const payoutSerial = await cashOut(ADA, parseUsd("50"), clock.now());
    clock.advance(60_000);
    const r2 = await credit(ADA_ADDR, parseUsd("5"));
    const all = await listActivity({ uow: t.uow }, ADA);
    expect(all.map((i) => [i.kind, i.serial])).toEqual([["received", r2], ["cash_out", payoutSerial], ["received", r1]]);
    expect(all[1]).toEqual({
      kind: "cash_out",
      serial: payoutSerial,
      amount: parseUsd("50"),
      payerName: null,
      label: "Cash out to GTBank ···6789",
      status: "on_its_way",
      createdAt: new Date(NOW.getTime() + 60_000),
    });
    expect(all[0]?.status).toBeNull();
    expect((await listActivity({ uow: t.uow }, ADA, undefined, 2)).map((i) => i.serial)).toEqual([r2, payoutSerial]);
    expect((await listActivity({ uow: t.uow }, ADA, { at: NOW, serial: r1 })).map((i) => i.serial)).toEqual([payoutSerial, r2]);
    expect((await listActivity({ uow: t.uow }, ADA, { at: NOW, serial: r1 }, 1)).map((i) => i.serial)).toEqual([payoutSerial]);
    expect(await listActivity({ uow: t.uow }, BOB)).toEqual([]);
  });

  it("tells a cash-out's outcome apart: a failed or returned one is back_in_balance, a completed one arrived", async () => {
    const failed = await cashOut(ADA, parseUsd("50"), clock.now());
    const done = await cashOutAs(ADA, parseUsd("20"), clock.now(), "STL-CASH-0002");
    await t.uow.run(async (r) => {
      const id = async (serial: string) => (await r.payouts.getBySerial(ADA, serial))?.id ?? "";
      await r.payouts.advance(await id(failed), 0, { state: "failed" }, { at: clock.now(), data: {} });
      await r.payouts.advance(await id(done), 0, { state: "completed" }, { at: clock.now(), data: {} });
    });
    const byStatus = Object.fromEntries((await listActivity({ uow: t.uow }, ADA)).map((i) => [i.serial, i.status]));
    expect(byStatus).toEqual({ [failed]: "back_in_balance", [done]: "arrived" });
  });

  describe("sends and withdrawals", () => {
    const ADDR = "0x1200000000000000000000000000000000aaab34";
    /** A transfer row for ADA, as confirm writes it (the quote row it points at first). */
    async function transfer(o: { serial: string; kind?: "send" | "withdraw"; state: string; at: Date; amount?: string; buffer?: string; actual?: string | null; to?: string }): Promise<string> {
      const id = newId();
      const quoteId = newId();
      const kind = o.kind ?? "send";
      const to = o.to ?? BOB_ADDR;
      let addressId: string | null = null;
      if (kind === "withdraw") {
        addressId = newId();
        await t.owner`insert into withdraw_addresses (id, user_id, chain, address, label, state, screened_at, created_at, usable_from, activated_at)
          values (${addressId}, ${ADA}, 'base', ${to}, 'Cold', 'active', ${NOW}, ${NOW}, ${NOW}, ${NOW})`;
      }
      await t.owner`insert into transfer_quotes (id, user_id, kind, recipient_user_id, withdraw_address_id, to_address, amount_usd, buffer_usd, estimate_usd, risk_version, limits_version, flags_version, expires_at, created_at)
        values (${quoteId}, ${ADA}, ${kind}, ${kind === "send" ? BOB : null}, ${addressId}, ${to}, ${o.amount ?? "50000000"}, ${o.buffer ?? "100000"}, 50000, 1, 1, 1, ${o.at}, ${o.at})`;
      await t.owner`insert into transfers (id, user_id, serial, quote_id, kind, recipient_user_id, withdraw_address_id, to_address, amount_usd, buffer_usd, actual_fee_usd, state, created_at)
        values (${id}, ${ADA}, ${o.serial}, ${quoteId}, ${kind}, ${kind === "send" ? BOB : null}, ${addressId}, ${to}, ${o.amount ?? "50000000"}, ${o.buffer ?? "100000"}, ${o.actual ?? null}, ${o.state}, ${o.at})`;
      return id;
    }

    it("a send reads 'Sent to {name}' with the total, a pending one carrying the whole buffer", async () => {
      await transfer({ serial: "STL-SEND-0001", state: "sending", at: NOW });
      await transfer({ serial: "STL-SEND-0002", state: "completed", at: new Date(NOW.getTime() + 1000), actual: "60000" });
      const [done, pending] = await listActivity({ uow: t.uow }, ADA);
      expect(done).toEqual({ kind: "sent", serial: "STL-SEND-0002", amount: usd(50_060_000n), payerName: null, label: "Sent to Bob", status: "arrived", createdAt: new Date(NOW.getTime() + 1000) });
      expect(pending).toMatchObject({ kind: "sent", amount: usd(50_100_000n), label: "Sent to Bob", status: "on_its_way" });
    });

    it("states map per D15, and a failed transfer shows the attempted amount, back in balance, not a total", async () => {
      let n = 0;
      for (const state of ["send_unknown", "send_unseen", "needs_review", "failed"]) {
        await transfer({ serial: `STL-SEND-000${++n}`, state, at: new Date(NOW.getTime() + n * 1000) });
      }
      const byState = (await listActivity({ uow: t.uow }, ADA)).reverse().map((i) => [i.status, i.amount]);
      expect(byState).toEqual([["checking", usd(50_100_000n)], ["checking", usd(50_100_000n)], ["checking", usd(50_100_000n)], ["back_in_balance", usd(50_000_000n)]]);
    });

    it("a withdrawal reads 'Sent to a saved address ···{last4}' and carries no address", async () => {
      await transfer({ serial: "STL-WDRW-0001", kind: "withdraw", state: "reserved", at: NOW, to: ADDR });
      const [w] = await listActivity({ uow: t.uow }, ADA);
      expect(w).toMatchObject({ kind: "withdrawal", label: "Sent to a saved address ···ab34", payerName: null, status: "on_its_way" });
      expect(Object.values(w ?? {}).map(String).join("|")).not.toContain(ADDR.slice(2, 30));
    });

    it("the recipient's received row says From @{sender} with the sender as payer", async () => {
      const id = await transfer({ serial: "STL-SEND-0001", state: "completed", at: NOW, actual: "60000" });
      const e = await chain.emit({ to: BOB_ADDR, amount: parseUsd("50") });
      await chain.confirm(e.txHash, 12);
      await handleDepositHint(deps(), { chain: "base", txHash: e.txHash, firstSeenAt: clock.now() });
      await t.owner`update deposits set transfer_id = ${id} where tx_hash = ${e.txHash}`;
      await t.owner`update receipts set transfer_id = ${id} where deposit_id = (select id from deposits where tx_hash = ${e.txHash})`;
      const [row] = await listActivity({ uow: t.uow }, BOB);
      expect(row).toMatchObject({ kind: "received", label: "From @ada", payerName: "Ada Okonkwo", status: null });
      // An ordinary payment keeps no label.
      const plain = await credit(BOB_ADDR, parseUsd("2"));
      expect((await listActivity({ uow: t.uow }, BOB)).find((i) => i.serial === plain)).toMatchObject({ label: null, payerName: null });
    });

    it("sends and withdrawals page with the same cursor as receipts and cash-outs", async () => {
      const r1 = await credit(ADA_ADDR, parseUsd("100"));
      await transfer({ serial: "STL-SEND-0001", state: "completed", at: new Date(NOW.getTime() + 60_000), actual: "60000" });
      clock.advance(120_000); // strictly after the send, so the order never depends on random serials
      const r2 = await credit(ADA_ADDR, parseUsd("5"));
      const all = await listActivity({ uow: t.uow }, ADA);
      expect(all.map((i) => i.kind).sort()).toEqual(["received", "received", "sent"]);
      expect((await listActivity({ uow: t.uow }, ADA, { at: NOW, serial: r1 }, 1)).map((i) => i.kind)).toEqual(["sent"]);
      expect((await listActivity({ uow: t.uow }, ADA)).map((i) => i.serial)[0]).toBe(r2);
    });
  });
});

/** A reserved payout for `userId`, written through the repos as confirm writes it. Returns its serial. */
async function cashOut(userId: string, amount: Usd, at: Date): Promise<string> {
  return cashOutAs(userId, amount, at, "STL-CASH-0001");
}

async function cashOutAs(userId: string, amount: Usd, at: Date, serial: string): Promise<string> {
  const bankId = (await t.owner<{ id: string }[]>`select id from bank_accounts where user_id = ${userId}`)[0]?.id ?? "";
  const quoteId = newId();
  await t.uow.run(async (r) => {
    await r.payouts.insertQuote({
      id: quoteId, userId, bankAccountId: bankId, amountUsd: amount, feeBps: 80, feeUsd: usd(400_000n), providerRate: "1416.74", effectiveRate: "1416.74",
      ngnGrossKobo: ngn(7_083_700n), feeNgnKobo: ngn(56_670n), ngnNetKobo: ngn(7_027_030n), expiresAt: new Date(at.getTime() + 60_000),
      providerExpiresAt: new Date(at.getTime() + 60_000), feeVersion: 1, riskVersion: 1, limitsVersion: 1, createdAt: at,
    });
    await r.payouts.insert({
      id: newId(), userId, serial, quoteId, bankAccountId: bankId, bankLabel: "GTBank ···6789", amountUsd: amount, feeUsd: usd(400_000n), feeBps: 80,
      ngnNetKobo: ngn(7_027_030n), effectiveRate: "1416.74", fundingMode: "deposit_address", feeVersion: 1, riskVersion: 1, limitsVersion: 1, createdAt: at,
    });
  });
  return serial;
}
