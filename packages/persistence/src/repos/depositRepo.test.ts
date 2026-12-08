import { usd } from "@settle/contracts";
import { depositEntry } from "@settle/domain";
import type { DepositRecord } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const TX = `0x${"ab".repeat(32)}`;
const KEY = `deposit:base:${TX}:0`;

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada')`;
  await t.owner`insert into ledger_accounts (key, kind, normal_side) values
    (${`user:${ADA}:available`}, 'user_available', 'credit'), ('holder:fake:a1:USDC', 'holder', 'debit')`;
});

/** The database's own error message (drizzle wraps it in "Failed query: ..."). */
async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { message?: string; constraint_name?: string } }).cause;
    return `${cause?.message ?? (e as Error).message} [${cause?.constraint_name ?? ""}]`;
  }
  throw new Error("expected the database to refuse");
}

const record = (over: Partial<DepositRecord> = {}): DepositRecord => ({
  id: "0192f0a0-0000-7000-8000-0000000000d1",
  chain: "base",
  txHash: TX,
  logIndex: 0,
  userId: ADA,
  toAddress: "0xab12ab12ab12ab12ab12ab12ab12ab12ab12ab12",
  tokenContract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  asset: "USDC",
  rawAmount: 5_000_000n,
  amount: usd(5_000_000n),
  status: "credited",
  entryKey: KEY,
  createdAt: new Date("2026-11-16T10:00:00Z"),
  ...over,
});
const entry = (logIndex = 0) =>
  depositEntry({ userId: ADA, provider: "fake", providerAccountId: "a1", asset: "USDC", chain: "base", txHash: TX, logIndex, amount: usd(5_000_000n) });

describe("deposits schema", () => {
  it("a credited deposit cannot commit without its journal entry", async () => {
    expect(await dbError(t.uow.run((r) => r.deposits.insertDeposit(record())))).toMatch(/violates foreign key constraint/);
    await t.uow.run(async (r) => {
      expect(await r.deposits.insertDeposit(record())).toEqual({ created: true, status: "credited" });
      await r.ledger.post(entry());
    });
    expect(await t.uow.run((r) => r.deposits.insertDeposit(record({ id: "0192f0a0-0000-7000-8000-0000000000d2" })))).toEqual({
      created: false,
      status: "credited",
    });
  });

  it("receivedCredit finds a credit from outside Settle, and nothing else", async () => {
    await t.uow.run(async (r) => {
      await r.deposits.insertDeposit(record());
      await r.ledger.post(entry());
      await r.deposits.insertDeposit(record({ id: "0192f0a0-0000-7000-8000-0000000000d2", logIndex: 1, entryKey: `deposit:base:${TX}:1`, fromSettle: true }));
      await r.ledger.post(entry(1));
      await r.deposits.insertDeposit(record({ id: "0192f0a0-0000-7000-8000-0000000000d3", logIndex: 2, status: "unsupported", entryKey: null }));
    });
    const found = (logIndex: number) => t.uow.run((r) => r.deposits.receivedCredit("base", TX, logIndex));
    expect(await found(0)).toEqual({ id: "0192f0a0-0000-7000-8000-0000000000d1", userId: ADA, amount: usd(5_000_000n), createdAt: new Date("2026-11-16T10:00:00Z") });
    expect(await found(1)).toBeNull(); // a send from another Settle wallet
    expect(await found(2)).toBeNull(); // not credited
    expect(await found(3)).toBeNull(); // unknown
  });

  it("the entry key must be the deposit's own key, and status and key go together", async () => {
    for (const bad of [
      record({ entryKey: `deposit:base:${TX}:1` }),
      record({ entryKey: null }),
      record({ status: "unsupported" }),
      record({ asset: null }),
      record({ txHash: TX.toUpperCase().replace("0X", "0x"), entryKey: `deposit:base:${TX.toUpperCase().replace("0X", "0x")}:0` }),
    ]) {
      expect(
        await dbError(
          t.uow.run(async (r) => {
            await r.ledger.post(entry());
            await r.deposits.insertDeposit(bad);
          }),
        ),
      ).toMatch(/violates check constraint/);
    }
  });

  it("app role cannot update or delete deposits and receipts", async () => {
    await t.uow.run((r) => r.deposits.insertDeposit(record({ status: "unsupported", entryKey: null })));
    await expect(t.db.$client`update deposits set status = 'credited'`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`update deposits set user_id = user_id`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`delete from deposits`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`update receipts set amount = amount`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`delete from receipts`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`delete from chain_cursors`).rejects.toThrow(/permission denied/);
  });

  it("the chain cursor never moves backwards", async () => {
    await t.uow.run((r) => r.deposits.advanceCursor("base", 100n));
    await t.uow.run((r) => r.deposits.advanceCursor("base", 50n));
    expect(await t.uow.run((r) => r.deposits.cursor("base"))).toBe(100n);
    await t.uow.run((r) => r.deposits.advanceCursor("base", 101n));
    expect(await t.uow.run((r) => r.deposits.cursor("base"))).toBe(101n);
    await expect(t.db.$client`update chain_cursors set block = 5`).rejects.toThrow(/backwards/);
    expect(await t.uow.run((r) => r.deposits.cursor("ethereum"))).toBeNull();
  });

  it("a receipt needs a credited deposit of the same user and amount", async () => {
    await t.owner`insert into users (id, username, display_name) values ('0192f0a0-0000-7000-8000-000000000002', 'bob', 'Bob')`;
    await t.uow.run((r) => r.deposits.insertDeposit(record({ status: "unsupported", entryKey: null })));
    const base = {
      id: "0192f0a0-0000-7000-8000-000000000001",
      serial: "STL-0000-0001",
      depositId: record().id,
      userId: ADA,
      linkId: null,
      intentId: null,
      payerName: null,
      amount: usd(5_000_000n),
      createdAt: new Date(),
    };
    expect(await dbError(t.uow.run((r) => r.deposits.insertReceipt(base)))).toMatch(/violates foreign key constraint/);
    await t.owner`truncate deposits cascade`;
    await t.uow.run(async (r) => {
      await r.deposits.insertDeposit(record());
      await r.ledger.post(entry());
    });
    expect(await dbError(t.uow.run((r) => r.deposits.insertReceipt({ ...base, amount: usd(5_000_001n) })))).toMatch(/violates foreign key constraint/);
    expect(
      await dbError(t.uow.run((r) => r.deposits.insertReceipt({ ...base, userId: "0192f0a0-0000-7000-8000-000000000002" }))),
    ).toMatch(/violates foreign key constraint "receipts_deposit_id_user_id_deposit_status_amount_fkey"/);
    expect(await t.uow.run((r) => r.deposits.insertReceipt(base))).toBe(true);
  });

  it("an intent backs at most one receipt", async () => {
    await t.owner`insert into payer_intents (id, user_id, payer_name, amount, expires_at, status)
      values ('0192f0a0-0000-7000-8000-0000000000e1', ${ADA}, 'Hans', 5000000, now() + interval '1 hour', 'matched')`;
    const receipt = (n: number) => ({
      id: `0192f0a0-0000-7000-8000-00000000000${n}`,
      serial: `STL-000${n}-0000`,
      depositId: `0192f0a0-0000-7000-8000-0000000000d${n}`,
      userId: ADA,
      linkId: null,
      intentId: "0192f0a0-0000-7000-8000-0000000000e1",
      payerName: "Hans",
      amount: usd(5_000_000n),
      createdAt: new Date(),
    });
    for (const n of [1, 2]) {
      await t.uow.run(async (r) => {
        await r.deposits.insertDeposit(record({ id: `0192f0a0-0000-7000-8000-0000000000d${n}`, logIndex: n, entryKey: `deposit:base:${TX}:${n}` }));
        await r.ledger.post(entry(n));
      });
    }
    expect(await t.uow.run((r) => r.deposits.insertReceipt(receipt(1)))).toBe(true);
    expect(await dbError(t.uow.run((r) => r.deposits.insertReceipt(receipt(2))))).toMatch(/duplicate key.*\[receipts_intent_id_key\]/);
    // Serial collisions are reported, not thrown, so the caller can draw again.
    expect(await t.uow.run((r) => r.deposits.insertReceipt({ ...receipt(2), serial: "STL-0001-0000", intentId: null, payerName: null }))).toBe(false);
  });
});
