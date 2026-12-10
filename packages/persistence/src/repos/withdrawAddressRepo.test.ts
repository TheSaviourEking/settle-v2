import { newId, usd } from "@settle/contracts";
import type { TransferQuoteRecord } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-11-19T10:00:00Z");
const LATER = new Date(NOW.getTime() + 86_400_000);
const EXT = "0x7777777777777777777777777777777777777777";
const BOB_ADDR = "0xab12ab12ab12ab12ab12ab12ab12ab12ab12ab12";

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob')`;
});

async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { message?: string } }).cause;
    return cause?.message ?? (e as Error).message;
  }
  throw new Error("expected the database to refuse");
}

const pending = (over: Partial<{ id: string; userId: string; address: string; label: string | null }> = {}) => ({
  id: newId(),
  userId: ADA,
  chain: "base" as const,
  address: EXT,
  label: "Ledger",
  screenedAt: NOW,
  createdAt: NOW,
  ...over,
});

async function insert(over: Parameters<typeof pending>[0] = {}): Promise<string> {
  const p = pending(over);
  expect(await t.uow.run((r) => r.withdrawAddresses.insertPending(p))).toBe(true);
  return p.id;
}

describe("withdraw_addresses", () => {
  it("stores a pending address, activates it once with its usable_from, and reads it back exactly", async () => {
    const id = await insert();
    expect(await t.uow.run((r) => r.withdrawAddresses.get(ADA, id))).toEqual({
      id, userId: ADA, chain: "base", address: EXT, label: "Ledger", state: "pending", usableFrom: null, screenedAt: NOW, createdAt: NOW, activatedAt: null, removedAt: null,
    });
    expect(await t.uow.run((r) => r.withdrawAddresses.activate(ADA, id, NOW, LATER))).toBe(true);
    expect(await t.uow.run((r) => r.withdrawAddresses.activate(ADA, id, NOW, LATER))).toBe(false);
    expect(await t.uow.run((r) => r.withdrawAddresses.get(ADA, id))).toMatchObject({ state: "active", usableFrom: LATER, activatedAt: NOW });
    expect(await t.uow.run((r) => r.withdrawAddresses.listActive(ADA))).toHaveLength(1);
  });

  it("is owner-scoped: another user can neither read, activate nor remove it", async () => {
    const id = await insert();
    await t.uow.run(async (r) => {
      expect(await r.withdrawAddresses.get(BOB, id)).toBeNull();
      expect(await r.withdrawAddresses.getForUse(BOB, id)).toBeNull();
      expect(await r.withdrawAddresses.activate(BOB, id, NOW, LATER)).toBe(false);
      expect(await r.withdrawAddresses.remove(BOB, id, NOW)).toBe(false);
      expect(await r.withdrawAddresses.listActive(BOB)).toEqual([]);
    });
    expect((await t.uow.run((r) => r.withdrawAddresses.get(ADA, id)))?.state).toBe("pending");
  });

  it("one live row per user and address; removing it frees the address for a new row", async () => {
    const id = await insert();
    expect(await t.uow.run((r) => r.withdrawAddresses.insertPending(pending()))).toBe(false);
    // Another user may save the same address.
    await insert({ userId: BOB });
    expect(await t.uow.run((r) => r.withdrawAddresses.findLive(ADA, "base", EXT))).toMatchObject({ id });
    expect(await t.uow.run((r) => r.withdrawAddresses.remove(ADA, id, NOW))).toBe(true);
    expect(await t.uow.run((r) => r.withdrawAddresses.remove(ADA, id, NOW))).toBe(false);
    expect(await t.uow.run((r) => r.withdrawAddresses.get(ADA, id))).toMatchObject({ state: "removed", removedAt: NOW });
    expect(await t.uow.run((r) => r.withdrawAddresses.findLive(ADA, "base", EXT))).toBeNull();
    await insert();
  });

  it("the database refuses an uppercase address, a long label, another chain and backwards states", async () => {
    expect(await dbError(t.uow.run((r) => r.withdrawAddresses.insertPending(pending({ address: `0x${"AB".repeat(20)}` }))))).toMatch(/violates check constraint/);
    expect(await dbError(t.uow.run((r) => r.withdrawAddresses.insertPending(pending({ label: "x".repeat(41) }))))).toMatch(/violates check constraint/);
    const id = await insert();
    await expect(t.owner`update withdraw_addresses set chain = 'ethereum' where id = ${id}`).rejects.toThrow(/check constraint/);
    await t.uow.run((r) => r.withdrawAddresses.remove(ADA, id, NOW));
    // Removed is final, even for the owner.
    await expect(t.owner`update withdraw_addresses set state = 'active', usable_from = now(), activated_at = now() where id = ${id}`).rejects.toThrow(/removed is final|state/);
  });

  it("settle_app may only move the state columns, never who, which address or the label", async () => {
    await insert();
    for (const col of ["user_id", "address", "chain", "label", "created_at"]) {
      await expect(t.db.$client.unsafe(`update withdraw_addresses set ${col} = ${col}`)).rejects.toThrow(/permission denied/);
    }
    await expect(t.db.$client.unsafe(`update withdraw_addresses set screened_at = screened_at`)).resolves.toBeDefined();
    await expect(t.db.$client.unsafe(`delete from withdraw_addresses`)).rejects.toThrow(/permission denied/);
  });

  it("isSettleAddress matches any Settle wallet address on any chain, case-insensitively", async () => {
    await t.uow.run((r) =>
      r.accounts.insertWallet({ userId: BOB, provider: "fake", providerAccountId: "acct-bob", addresses: [{ chain: "base", address: BOB_ADDR }], now: NOW }),
    );
    await t.uow.run(async (r) => {
      expect(await r.withdrawAddresses.isSettleAddress(BOB_ADDR)).toBe(true);
      expect(await r.withdrawAddresses.isSettleAddress(BOB_ADDR.toUpperCase().replace("0X", "0x"))).toBe(true);
      expect(await r.withdrawAddresses.isSettleAddress(EXT)).toBe(false);
    });
    // Stored on another chain, in another case: still Settle's.
    await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('ethereum', ${EXT.replace(/7/g, "A").replace("0x", "0x")}, ${BOB}, 'acct-bob')`;
    expect(await t.uow.run((r) => r.withdrawAddresses.isSettleAddress(EXT.replace(/7/g, "a")))).toBe(true);
  });
});

describe("transfer foreign keys to withdraw_addresses", () => {
  const quote = (withdrawAddressId: string): TransferQuoteRecord => ({
    id: newId(), userId: ADA, kind: "withdraw", recipientUserId: null, withdrawAddressId, toAddress: EXT, amountUsd: usd(5_000_000n), bufferUsd: usd(100_000n),
    estimateUsd: usd(50_000n), linkId: null, note: null, riskVersion: 1, limitsVersion: 1, flagsVersion: 1, expiresAt: NOW, createdAt: NOW,
  });

  it("a withdraw quote or transfer must name a stored address", async () => {
    expect(await dbError(t.uow.run((r) => r.transfers.insertQuote(quote(newId()))))).toMatch(/foreign key/);
    const id = await insert();
    const q = quote(id);
    await t.uow.run((r) => r.transfers.insertQuote(q));
    const base = { userId: ADA, serial: "STL-WDRW-0001", quoteId: q.id, kind: "withdraw" as const, recipientUserId: null, toAddress: EXT, amountUsd: q.amountUsd, bufferUsd: q.bufferUsd, linkId: null, note: null, createdAt: NOW };
    expect(await dbError(t.uow.run((r) => r.transfers.insert({ ...base, id: newId(), withdrawAddressId: newId() })))).toMatch(/foreign key/);
    await t.uow.run((r) => r.transfers.insert({ ...base, id: newId(), withdrawAddressId: id }));
  });
});

describe("owner-bound address keys", () => {
  it("a transfer cannot reference another user's address", async () => {
    const bobs = await insert({ userId: BOB });
    const q = (userId: string, withdrawAddressId: string): TransferQuoteRecord => ({
      id: newId(), userId, kind: "withdraw", recipientUserId: null, withdrawAddressId, toAddress: EXT, amountUsd: usd(5_000_000n), bufferUsd: usd(100_000n),
      estimateUsd: usd(50_000n), linkId: null, note: null, riskVersion: 1, limitsVersion: 1, flagsVersion: 1, expiresAt: NOW, createdAt: NOW,
    });
    // Ada's quote naming Bob's address: refused, even though the address exists.
    expect(await dbError(t.uow.run((r) => r.transfers.insertQuote(q(ADA, bobs))))).toMatch(/foreign key/);
    // Ada's transfer naming Bob's address, on an otherwise valid quote of Ada's own: refused too.
    const adas = await insert();
    const mine = q(ADA, adas);
    await t.uow.run((r) => r.transfers.insertQuote(mine));
    const base = { userId: ADA, serial: "STL-WDRW-0002", quoteId: mine.id, kind: "withdraw" as const, recipientUserId: null, toAddress: EXT, amountUsd: mine.amountUsd, bufferUsd: mine.bufferUsd, linkId: null, note: null, createdAt: NOW };
    expect(await dbError(t.uow.run((r) => r.transfers.insert({ ...base, id: newId(), withdrawAddressId: bobs })))).toMatch(/foreign key/);
    // Bob's own quote may.
    await t.uow.run((r) => r.transfers.insertQuote(q(BOB, bobs)));
  });
});

describe("accounts.contactsOf", () => {
  it("every way to reach the user, email first", async () => {
    await t.owner`insert into contacts (kind, value, user_id) values ('phone', '+2348030000000', ${ADA}), ('email', 'ada@example.com', ${ADA})`;
    expect(await t.uow.run((r) => r.accounts.contactsOf(ADA))).toEqual([
      { kind: "email", value: "ada@example.com" },
      { kind: "phone", value: "+2348030000000" },
    ]);
    expect(await t.uow.run((r) => r.accounts.contactsOf(BOB))).toEqual([]);
  });
});
