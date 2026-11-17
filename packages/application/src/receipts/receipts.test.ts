import { parseUsd, type Usd } from "@settle/contracts";
import { createFakeChain, FixedClock, type FakeChain } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import type { RandomSource } from "@settle/ports";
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
  await t.owner`insert into bank_accounts (id, user_id, bank_code, account_number, account_name, verified) values
    ('0192f0a0-0000-7000-8000-0000000000b1', ${ADA}, '058', '0123456789', 'ADA OKONKWO', true)`;
  await t.owner`insert into wallet_accounts (id, user_id, provider, provider_account_id) values
    ('0192f0a0-0000-7000-8000-0000000000a1', ${ADA}, 'fake', 'acct-ada'),
    ('0192f0a0-0000-7000-8000-0000000000a2', ${BOB}, 'fake', 'acct-bob')`;
  await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values
    ('base', ${ADA_ADDR}, ${ADA}, 'acct-ada'), ('base', ${BOB_ADDR}, ${BOB}, 'acct-bob')`;
  await t.owner`insert into ledger_accounts (key, kind, normal_side) values
    (${`user:${ADA}:available`}, 'user_available', 'credit'), (${`user:${BOB}:available`}, 'user_available', 'credit'),
    ('holder:fake:acct-ada:USDC', 'holder', 'debit'), ('holder:fake:acct-bob:USDC', 'holder', 'debit')`;
});

const deps = (): DepositDeps => ({ uow: t.uow, clock, observer: chain, random, payable: [{ chain: "base", asset: "USDC" }] });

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
      { serial: second, amount: parseUsd("2"), payerName: null, createdAt: new Date(NOW.getTime() + 120_000) },
      { serial: first, amount: parseUsd("1"), payerName: null, createdAt: NOW },
    ]);
    for (const item of all) expect(Object.keys(item).sort()).toEqual(["amount", "createdAt", "payerName", "serial"]);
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
});
