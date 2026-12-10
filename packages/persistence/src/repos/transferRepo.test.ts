import { TRANSFER_STATES, newId, usd } from "@settle/contracts";
import { depositEntry } from "@settle/domain";
import type { DepositRecord, NewTransfer, ReceiptRecord, TransferQuoteRecord } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDb } from "../test/index.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const CY = "0192f0a0-0000-7000-8000-000000000003";
const NOW = new Date("2026-11-19T10:00:00Z");
const TX = `0x${"cd".repeat(32)}`;
const BOB_ADDR = "0xab12ab12ab12ab12ab12ab12ab12ab12ab12ab12";

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob'), (${CY}, 'cy', 'Cy')`;
});

const quote = (over: Partial<TransferQuoteRecord> = {}): TransferQuoteRecord => ({
  id: newId(),
  userId: ADA,
  kind: "send",
  recipientUserId: BOB,
  withdrawAddressId: null,
  toAddress: BOB_ADDR,
  amountUsd: usd(50_000_000n),
  bufferUsd: usd(100_000n),
  estimateUsd: usd(50_000n),
  linkId: null,
  note: null,
  riskVersion: 3,
  limitsVersion: 1,
  flagsVersion: 3,
  expiresAt: new Date(NOW.getTime() + 60_000),
  createdAt: NOW,
  ...over,
});

/**
 * Serials are UNIQUE: a counter, not random bits (the last 4 hex digits of an id are only 16 random bits, so two
 * makes in one test could draw the same serial).
 */
let serialSeq = 0;
const nextSerial = (): string => `STL-${(++serialSeq).toString(36).toUpperCase().padStart(4, "0")}-0001`;

/** Quote + transfer through the app role's repo. */
async function make(over: Partial<NewTransfer> = {}, qOver: Partial<TransferQuoteRecord> = {}): Promise<NewTransfer> {
  const q = quote({ ...qOver, ...(over.userId ? { userId: over.userId } : {}), ...(over.amountUsd ? { amountUsd: over.amountUsd } : {}) });
  const n: NewTransfer = {
    id: newId(),
    userId: q.userId,
    serial: nextSerial(),
    quoteId: q.id,
    kind: q.kind,
    recipientUserId: q.recipientUserId,
    withdrawAddressId: q.withdrawAddressId,
    toAddress: q.toAddress,
    amountUsd: q.amountUsd,
    bufferUsd: q.bufferUsd,
    linkId: null,
    note: null,
    createdAt: NOW,
    ...over,
  };
  await t.uow.run(async (r) => {
    await r.transfers.insertQuote(q);
    expect(await r.transfers.insert(n)).toBe(true);
  });
  return n;
}

async function dbError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const cause = (e as { cause?: { message?: string } }).cause;
    return cause?.message ?? (e as Error).message;
  }
  throw new Error("expected the database to refuse");
}

describe("migration 0021 shape", () => {
  it("every transfer state check lists exactly TRANSFER_STATES", async () => {
    const defs = await t.owner<{ def: string }[]>`
      select pg_get_constraintdef(oid) as def from pg_constraint
      where conrelid in ('transfers'::regclass, 'transfer_events'::regclass) and contype = 'c' and pg_get_constraintdef(oid) ~ 'reserved'`;
    expect(defs).toHaveLength(3); // transfers.state, transfer_events.from_state, transfer_events.to_state
    for (const { def } of defs) {
      const listed = [...def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort();
      expect(listed).toEqual([...TRANSFER_STATES].sort());
    }
  });

  it("transfer_events rejects update and delete, even for the owner", async () => {
    const n = await make();
    expect(await t.owner`select 1 from transfer_events where transfer_id = ${n.id}`).toHaveLength(1);
    await expect(t.owner`update transfer_events set to_state = 'failed'`).rejects.toThrow(/append-only/);
    await expect(t.owner`delete from transfer_events`).rejects.toThrow(/append-only/);
    await expect(t.db.$client.unsafe(`update transfer_events set to_state = 'failed'`)).rejects.toThrow(/permission denied/);
  });

  it("settle_app cannot update a transfer's amount (or who, to whom, or which quote)", async () => {
    await make();
    const asApp = (col: string) => t.db.$client.unsafe(`update transfers set ${col} = ${col}`);
    for (const col of ["amount_usd", "buffer_usd", "user_id", "recipient_user_id", "to_address", "quote_id", "serial", "kind"]) {
      await expect(asApp(col)).rejects.toThrow(/permission denied/);
    }
    await expect(t.db.$client.unsafe(`update transfers set state_version = state_version`)).resolves.toBeDefined();
    await expect(t.db.$client.unsafe(`update transfer_quotes set amount_usd = amount_usd`)).rejects.toThrow(/permission denied/);
    await expect(t.db.$client.unsafe(`delete from transfers`)).rejects.toThrow(/permission denied/);
  });

  it("a send names a recipient and no address; a withdrawal the reverse", async () => {
    for (const bad of [
      quote({ recipientUserId: null }),
      quote({ withdrawAddressId: newId() }),
      quote({ kind: "withdraw" }),
      quote({ kind: "withdraw", recipientUserId: null, withdrawAddressId: null }),
    ]) {
      expect(await dbError(t.uow.run((r) => r.transfers.insertQuote(bad)))).toMatch(/violates check constraint/);
    }
    const addressId = newId();
    await t.uow.run(async (r) => {
      await r.withdrawAddresses.insertPending({ id: addressId, userId: ADA, chain: "base", address: BOB_ADDR, label: null, screenedAt: NOW, createdAt: NOW });
      await r.transfers.insertQuote(quote({ kind: "withdraw", recipientUserId: null, withdrawAddressId: addressId }));
    });
  });

  it("a quote below $1 or with a note over 80 characters is refused", async () => {
    expect(await dbError(t.uow.run((r) => r.transfers.insertQuote(quote({ amountUsd: usd(999_999n) }))))).toMatch(/violates check constraint/);
    expect(await dbError(t.uow.run((r) => r.transfers.insertQuote(quote({ note: "x".repeat(81) }))))).toMatch(/violates check constraint/);
  });
});

describe("transfers", () => {
  it("stores a transfer as reserved at version 0 with its first event, and reads it back exactly", async () => {
    const n = await make({ note: "lunch" });
    const got = await t.uow.run((r) => r.transfers.get(n.id));
    expect(got).toMatchObject({ ...n, state: "reserved", stateVersion: 0, txHash: null, fromBlock: null, updatedAt: NOW });
    expect(got?.amountUsd).toBe(usd(50_000_000n));
    const events = await t.owner`select from_state, to_state from transfer_events where transfer_id = ${n.id}`;
    expect(events).toEqual([{ from_state: null, to_state: "reserved" }]);
  });

  it("a taken serial reports false; a second transfer for one quote throws", async () => {
    const n = await make();
    const q2 = quote();
    await t.uow.run(async (r) => {
      await r.transfers.insertQuote(q2);
      expect(await r.transfers.insert({ ...n, id: newId(), quoteId: q2.id })).toBe(false);
    });
    expect(await dbError(t.uow.run((r) => r.transfers.insert({ ...n, id: newId(), serial: "STL-ZZZZ-0002" })))).toMatch(/duplicate key/);
  });

  it("looks a transfer up by id or serial, for its owner only", async () => {
    const n = await make();
    expect((await t.uow.run((r) => r.transfers.getForUser(ADA, n.id)))?.id).toBe(n.id);
    expect((await t.uow.run((r) => r.transfers.getForUser(ADA, n.serial)))?.id).toBe(n.id);
    expect(await t.uow.run((r) => r.transfers.getForUser(BOB, n.id))).toBeNull();
    expect(await t.uow.run((r) => r.transfers.getForUser(BOB, n.serial))).toBeNull();
    expect(await t.uow.run((r) => r.transfers.getForUser(ADA, "not-a-serial"))).toBeNull();
  });

  it("findByQuote finds the quote's transfer, for its owner only", async () => {
    const n = await make();
    expect((await t.uow.run((r) => r.transfers.findByQuote(ADA, n.quoteId)))?.id).toBe(n.id);
    expect(await t.uow.run((r) => r.transfers.findByQuote(BOB, n.quoteId))).toBeNull();
    expect(await t.uow.run((r) => r.transfers.findByQuote(ADA, newId()))).toBeNull();
  });

  it("marks a quote used once", async () => {
    const q = quote();
    await t.uow.run((r) => r.transfers.insertQuote(q));
    expect((await t.uow.run((r) => r.transfers.getQuote(ADA, q.id)))?.usedAt).toBeNull();
    expect(await t.uow.run((r) => r.transfers.getQuote(BOB, q.id))).toBeNull();
    expect(await t.uow.run((r) => r.transfers.markQuoteUsed(q.id, NOW))).toBe(true);
    expect(await t.uow.run((r) => r.transfers.markQuoteUsed(q.id, NOW))).toBe(false);
    expect(await t.uow.run((r) => r.transfers.getQuote(ADA, q.id))).toMatchObject({ usedAt: NOW, estimateUsd: usd(50_000n), flagsVersion: 3 });
  });

  it("advance applies the patch, bumps the version and writes one event", async () => {
    const n = await make();
    const at = new Date(NOW.getTime() + 1000);
    expect(await t.uow.run((r) => r.transfers.advance(n.id, 0, { state: "sending", fromBlock: 123n, sendingAt: at }, { at, data: { t: "sending" } }))).toBe(true);
    expect(await t.uow.run((r) => r.transfers.get(n.id))).toMatchObject({ state: "sending", stateVersion: 1, fromBlock: 123n, sendingAt: at, updatedAt: at, txHash: null });
    expect(await t.owner`select from_state, to_state, event from transfer_events where transfer_id = ${n.id} order by at`).toEqual([
      { from_state: null, to_state: "reserved", event: { t: "reserved" } },
      { from_state: "reserved", to_state: "sending", event: { t: "sending" } },
    ]);
  });

  it("advance with a stale version is a conflict and writes no event", async () => {
    const n = await make();
    const at = new Date(NOW.getTime() + 1000);
    expect(await t.uow.run((r) => r.transfers.advance(n.id, 0, { state: "sending" }, { at, data: { t: "a" } }))).toBe(true);
    expect(await t.uow.run((r) => r.transfers.advance(n.id, 0, { state: "failed", failureReason: "x" }, { at, data: { t: "b" } }))).toBe(false);
    expect(await t.uow.run((r) => r.transfers.get(n.id))).toMatchObject({ state: "sending", stateVersion: 1, failureReason: null });
    expect(await t.owner`select 1 from transfer_events where transfer_id = ${n.id}`).toHaveLength(2);
  });

  it("two racing advances from one version: exactly one wins", async () => {
    const n = await make();
    const at = new Date(NOW.getTime() + 1000);
    const results = await Promise.all([
      t.uow.run((r) => r.transfers.advance(n.id, 0, { state: "sending" }, { at, data: { t: "a" } })),
      t.uow.run((r) => r.transfers.advance(n.id, 0, { state: "failed" }, { at, data: { t: "b" } })),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await t.owner`select 1 from transfer_events where transfer_id = ${n.id}`).toHaveLength(2);
  });

  it("a second transfer with the same tx hash is refused", async () => {
    const a = await make();
    const b = await make();
    const at = new Date(NOW.getTime() + 1000);
    expect(await t.uow.run((r) => r.transfers.advance(a.id, 0, { txHash: TX }, { at, data: {} }))).toBe(true);
    expect(await dbError(t.uow.run((r) => r.transfers.advance(b.id, 0, { txHash: TX }, { at, data: {} })))).toMatch(/duplicate key/);
    // Rolled back whole: no event for the refused one, and a null hash is never a clash.
    expect(await t.owner`select 1 from transfer_events where transfer_id = ${b.id}`).toHaveLength(1);
  });

  it("listActive returns the named states, least recently updated first", async () => {
    const a = await make();
    const b = await make();
    const c = await make();
    const later = new Date(NOW.getTime() + 5000);
    await t.uow.run((r) => r.transfers.advance(a.id, 0, { state: "sending" }, { at: later, data: {} }));
    await t.uow.run((r) => r.transfers.advance(c.id, 0, { state: "send_unseen" }, { at: new Date(NOW.getTime() + 1000), data: {} }));
    const ids = async (s: readonly ("reserved" | "sending" | "send_unseen")[]) => (await t.uow.run((r) => r.transfers.listActive(s, 10))).map((x) => x.id);
    expect(await ids(["reserved"])).toEqual([b.id]);
    expect(await ids(["sending", "send_unseen"])).toEqual([c.id, a.id]);
    expect(await ids([])).toEqual([]);
    expect(await t.uow.run((r) => r.transfers.listActive(["sending", "send_unseen", "reserved"], 2))).toHaveLength(2);
  });
});

describe("transfers.usedToday", () => {
  const since = new Date("2026-11-18T23:00:00Z");
  it("ignores failed transfers, other users and anything before the cut-off", async () => {
    const a = await make({ amountUsd: usd(5_000_000n), createdAt: new Date("2026-11-19T09:00:00Z") });
    const f = await make({ amountUsd: usd(7_000_000n), createdAt: new Date("2026-11-19T09:00:00Z") });
    await make({ amountUsd: usd(11_000_000n), createdAt: since });
    await make({ amountUsd: usd(13_000_000n), createdAt: new Date("2026-11-18T22:59:59.999Z") });
    await make({ userId: BOB, recipientUserId: ADA, amountUsd: usd(17_000_000n), createdAt: new Date("2026-11-19T09:00:00Z") });
    expect(await t.uow.run((r) => r.transfers.advance(f.id, 0, { state: "failed", failureReason: "x" }, { at: NOW, data: {} }))).toBe(true);
    expect(a.userId).toBe(ADA);
    expect(await t.uow.run((r) => r.transfers.usedToday(ADA, since))).toBe(usd(16_000_000n));
    expect(await t.uow.run((r) => r.transfers.usedToday(BOB, since))).toBe(usd(17_000_000n));
    expect(await t.uow.run((r) => r.transfers.usedToday(CY, since))).toBe(usd(0n));
  });
});

describe("transfers.sentWithHash and recentRecipients", () => {
  it("finds only a sent or completed transfer by its hash, and only on Base", async () => {
    const n = await make();
    const at = new Date(NOW.getTime() + 1000);
    await t.uow.run((r) => r.transfers.advance(n.id, 0, { state: "send_unknown", txHash: TX }, { at, data: {} }));
    expect(await t.uow.run((r) => r.transfers.sentWithHash("base", TX))).toBeNull();
    await t.uow.run((r) => r.transfers.advance(n.id, 1, { state: "sent" }, { at, data: {} }));
    expect((await t.uow.run((r) => r.transfers.sentWithHash("base", TX)))?.id).toBe(n.id);
    expect(await t.uow.run((r) => r.transfers.sentWithHash("ethereum", TX))).toBeNull();
    expect(await t.uow.run((r) => r.transfers.sentWithHash("base", `0x${"00".repeat(32)}`))).toBeNull();
    await t.uow.run((r) => r.transfers.advance(n.id, 2, { state: "completed" }, { at, data: {} }));
    expect((await t.uow.run((r) => r.transfers.sentWithHash("base", TX)))?.id).toBe(n.id);
  });

  it("lists distinct recipients, most recent send first, skipping failed sends", async () => {
    await make({ createdAt: new Date("2026-11-19T08:00:00Z") });
    await make({ recipientUserId: CY, createdAt: new Date("2026-11-19T09:00:00Z") });
    await make({ createdAt: new Date("2026-11-19T10:00:00Z") });
    const failed = await make({ recipientUserId: ADA, userId: ADA, createdAt: new Date("2026-11-19T11:00:00Z") }, { recipientUserId: ADA });
    await t.uow.run((r) => r.transfers.advance(failed.id, 0, { state: "failed" }, { at: NOW, data: {} }));
    await make({ userId: BOB, recipientUserId: CY, createdAt: new Date("2026-11-19T12:00:00Z") });
    const got = await t.uow.run((r) => r.transfers.recentRecipients(ADA, 10));
    expect(got.map((x) => x.userId)).toEqual([BOB, CY]);
    expect(got[0]?.lastSentAt).toEqual(new Date("2026-11-19T10:00:00Z"));
    expect(await t.uow.run((r) => r.transfers.recentRecipients(ADA, 1))).toHaveLength(1);
  });
});

describe("deposit and receipt links", () => {
  const deposit = (over: Partial<DepositRecord> = {}): DepositRecord => ({
    id: "0192f0a0-0000-7000-8000-0000000000d1",
    chain: "base",
    txHash: TX,
    logIndex: 0,
    userId: BOB,
    toAddress: BOB_ADDR,
    tokenContract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    asset: "USDC",
    rawAmount: 50_000_000n,
    amount: usd(50_000_000n),
    status: "credited",
    entryKey: `deposit:base:${TX}:0`,
    createdAt: NOW,
    ...over,
  });
  const receipt = (over: Partial<ReceiptRecord> = {}): ReceiptRecord => ({
    id: newId(),
    serial: "STL-AAAA-0001",
    depositId: "0192f0a0-0000-7000-8000-0000000000d1",
    userId: BOB,
    linkId: null,
    intentId: null,
    payerName: null,
    amount: usd(50_000_000n),
    createdAt: NOW,
    ...over,
  });

  beforeEach(async () => {
    await t.owner`insert into ledger_accounts (key, kind, normal_side) values
      (${`user:${BOB}:available`}, 'user_available', 'credit'), ('holder:fake:a1:USDC', 'holder', 'debit')`;
    await t.uow.run(async (r) => {
      await r.ledger.post(depositEntry({ userId: BOB, provider: "fake", providerAccountId: "a1", asset: "USDC", chain: "base", txHash: TX, logIndex: 0, amount: usd(50_000_000n) }));
      await r.deposits.insertDeposit(deposit());
    });
  });

  it("finds a deposit by transaction and destination", async () => {
    expect(await t.uow.run((r) => r.deposits.depositByTx("base", TX, BOB_ADDR))).toEqual({
      id: deposit().id,
      userId: BOB,
      amount: usd(50_000_000n),
      status: "credited",
      transferId: null,
    });
    expect(await t.uow.run((r) => r.deposits.depositByTx("base", TX, "0x" + "11".repeat(20)))).toBeNull();
    expect(await t.uow.run((r) => r.deposits.depositByTx("ethereum", TX, BOB_ADDR))).toBeNull();
  });

  it("linkTransfer is set-once", async () => {
    const n1 = await make();
    const n2 = await make();
    const id = deposit().id;
    expect(await t.uow.run((r) => r.deposits.receivedCredit("base", TX, 0))).toMatchObject({ id });
    expect(await t.uow.run((r) => r.deposits.linkTransfer(id, n1.id))).toBe(true);
    expect(await t.uow.run((r) => r.deposits.linkTransfer(id, n2.id))).toBe(false);
    expect(await t.uow.run((r) => r.deposits.linkTransfer(id, n1.id))).toBe(false);
    expect((await t.uow.run((r) => r.deposits.depositByTx("base", TX, BOB_ADDR)))?.transferId).toBe(n1.id);
    // A deposit that is a Settle send is no money received: receivedCredit skips it (D8).
    expect(await t.uow.run((r) => r.deposits.receivedCredit("base", TX, 0))).toBeNull();
    // The trigger binds the owner too.
    await expect(t.owner`update deposits set transfer_id = ${n2.id}`).rejects.toThrow(/set once/);
    await expect(t.owner`update deposits set transfer_id = null`).rejects.toThrow(/set once/);
  });

  it("fillPayerName never overwrites a name", async () => {
    const id = deposit().id;
    // No receipt yet: nothing to fill.
    expect(await t.uow.run((r) => r.deposits.fillPayerName(id, "Ada"))).toBe(false);
    await t.uow.run((r) => r.deposits.insertReceipt(receipt()));
    expect(await t.uow.run((r) => r.deposits.fillPayerName(id, "Ada"))).toBe(true);
    expect(await t.uow.run((r) => r.deposits.fillPayerName(id, "Eve"))).toBe(false);
    expect((await t.owner<{ payer_name: string }[]>`select payer_name from receipts`)[0]?.payer_name).toBe("Ada");
    await expect(t.owner`update receipts set payer_name = 'Eve'`).rejects.toThrow(/set once/);
  });

  it("a send's receipt may carry a name without an intent; an intent's receipt still needs one", async () => {
    await t.uow.run(async (r) => expect(await r.deposits.insertReceipt(receipt({ payerName: "Ada" }))).toBe(true));
    expect((await t.owner<{ payer_name: string }[]>`select payer_name from receipts`)[0]?.payer_name).toBe("Ada");
    await t.owner`insert into payer_intents (id, user_id, payer_name, amount, expires_at) values (${CY}, ${BOB}, 'Zed', 50000000, ${NOW})`;
    await t.owner`delete from receipts`;
    expect(await dbError(t.uow.run((r) => r.deposits.insertReceipt(receipt({ intentId: CY }))))).toMatch(/violates check constraint/);
  });

  it("the app role may update only the payer name of a receipt", async () => {
    await expect(t.db.$client.unsafe(`update receipts set amount = amount`)).rejects.toThrow(/permission denied/);
    await expect(t.db.$client.unsafe(`update receipts set payer_name = payer_name`)).resolves.toBeDefined();
  });

  it("a deposit paid from a Settle wallet is never taken as a cash-out's refund, linked or not", async () => {
    const since = new Date(NOW.getTime() - 1000);
    await t.owner`delete from receipts`;
    await t.owner`update deposits set from_settle = true`;
    expect(await t.uow.run((r) => r.deposits.findUnlinkedRefund(BOB, since, usd(1_000_000n)))).toBeNull();
    // The app role can never change it.
    await expect(t.db.$client.unsafe(`update deposits set from_settle = false`)).rejects.toThrow(/permission denied/);
  });

  it("lists unlinked Settle-origin deposits with no receipt, until flagged once", async () => {
    const id = deposit().id;
    const list = () => t.uow.run((r) => r.deposits.listUnlinkedSettleDeposits(10));
    expect(await list()).toEqual([]); // not from a Settle wallet
    await t.owner`update deposits set from_settle = true`;
    expect(await list()).toEqual([{ id, chain: "base", txHash: TX, userId: BOB, toAddress: BOB_ADDR, amount: usd(50_000_000n), createdAt: NOW }]);
    expect(await t.uow.run((r) => r.deposits.receiptOf(id))).toBeNull();
    expect(await t.uow.run((r) => r.deposits.markDepositReviewFlagged(id, NOW))).toBe(true);
    expect(await t.uow.run((r) => r.deposits.markDepositReviewFlagged(id, NOW))).toBe(false);
    expect(await list()).toEqual([]);
  });

  it("a send's receipt names its send and may name the request it pays; transfer_id is set once", async () => {
    const n = await make();
    const link = "0192f0a0-0000-7000-8000-0000000000e1";
    await t.owner`insert into payment_links (id, user_id, slug, amount) values (${link}, ${BOB}, 'req1abcd', 50000000)`;
    // A link without an intent or a send is still refused.
    expect(await dbError(t.uow.run((r) => r.deposits.insertReceipt(receipt({ linkId: link }))))).toMatch(/violates check constraint/);
    await t.uow.run(async (r) => expect(await r.deposits.insertReceipt(receipt({ linkId: link, transferId: n.id, payerName: "Ada" }))).toBe(true));
    expect(await t.uow.run((r) => r.deposits.receiptOf(deposit().id))).toEqual({ serial: "STL-AAAA-0001", payerName: "Ada" });
    const other = await make();
    await expect(t.owner`update receipts set transfer_id = ${other.id}`).rejects.toThrow(/set once/);
    await expect(t.db.$client.unsafe(`update receipts set transfer_id = null`)).rejects.toThrow(/permission denied/);
  });

  it("a deposit that credits a send is never taken as a cash-out's refund", async () => {
    const id = deposit().id;
    const since = new Date(NOW.getTime() - 1000);
    expect((await t.uow.run((r) => r.deposits.findUnlinkedRefund(BOB, since, usd(1_000_000n))))?.id).toBe(id);
    const n = await make();
    await t.uow.run((r) => r.deposits.linkTransfer(id, n.id));
    expect(await t.uow.run((r) => r.deposits.findUnlinkedRefund(BOB, since, usd(1_000_000n)))).toBeNull();
  });

  it("lockTx serialises two transactions on one transaction hash, and only that hash", async () => {
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    let locked!: () => void;
    const isLocked = new Promise<void>((res) => (locked = res));
    const first = t.uow.run(async (r) => {
      await r.deposits.lockTx("base", TX);
      locked();
      await held;
      order.push("first");
    });
    await isLocked;
    // Another hash is not blocked.
    await t.uow.run((r) => r.deposits.lockTx("base", `0x${"00".repeat(32)}`));
    // The same hash in another casing is the same lock.
    const second = t.uow.run(async (r) => {
      await r.deposits.lockTx("base", `0x${TX.slice(2).toUpperCase()}`);
      order.push("second");
    });
    await new Promise((res) => setTimeout(res, 200));
    expect(order).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
  });
});

describe("transfers: what the send worker reads", () => {
  it("holderOfHash names the transfer holding a hash, in any state", async () => {
    const a = await make();
    const at = new Date(NOW.getTime() + 1000);
    expect(await t.uow.run((r) => r.transfers.holderOfHash(TX))).toBeNull();
    await t.uow.run((r) => r.transfers.advance(a.id, 0, { state: "needs_review", txHash: TX }, { at, data: {} }));
    expect(await t.uow.run((r) => r.transfers.holderOfHash(TX))).toBe(a.id);
    expect(await t.uow.run((r) => r.transfers.holderOfHash(`0x${"00".repeat(32)}`))).toBeNull();
  });

  it("listActive pages after a cursor, so rows that never change cannot starve the rest", async () => {
    const made = [await make(), await make(), await make()];
    for (const [i, n] of made.entries()) {
      await t.uow.run((r) => r.transfers.advance(n.id, 0, { state: "send_unknown" }, { at: new Date(NOW.getTime() + 1000 * (i + 1)), data: {} }));
    }
    const first = await t.uow.run((r) => r.transfers.listActive(["send_unknown"], 2));
    expect(first.map((x) => x.id)).toEqual([made[0]?.id, made[1]?.id]);
    const last = first.at(-1);
    if (!last) throw new Error("empty page");
    const next = await t.uow.run((r) => r.transfers.listActive(["send_unknown"], 2, { updatedAt: last.updatedAt, id: last.id }));
    expect(next.map((x) => x.id)).toEqual([made[2]?.id]);
  });

  it("sendCouldExplain: a send to that recipient of exactly that amount still on its way", async () => {
    const at = new Date(NOW.getTime() + 1000);
    const n = await make();
    const could = (u = BOB, a = usd(50_000_000n)) => t.uow.run((r) => r.transfers.sendCouldExplain(u, a));
    expect(await could()).toBe(false); // reserved: nothing can have moved
    for (const [v, state] of (["sending", "send_unknown", "send_unseen", "sent"] as const).entries()) {
      await t.uow.run((r) => r.transfers.advance(n.id, v, { state }, { at, data: {} }));
      expect(await could()).toBe(true);
    }
    expect(await could(CY)).toBe(false);
    expect(await could(BOB, usd(50_000_001n))).toBe(false);
    await t.uow.run((r) => r.transfers.advance(n.id, 4, { state: "completed" }, { at, data: {} }));
    expect(await could()).toBe(false);
  });

  it("setScanCursor only moves forward, without a version bump or an event", async () => {
    const n = await make();
    await t.uow.run((r) => r.transfers.setScanCursor(n.id, 100n));
    await t.uow.run((r) => r.transfers.setScanCursor(n.id, 50n));
    const x = await t.uow.run((r) => r.transfers.get(n.id));
    expect(x?.scanCursorBlock).toBe(100n);
    expect(x?.stateVersion).toBe(0);
    expect(await t.owner`select 1 from transfer_events where transfer_id = ${n.id}`).toHaveLength(1);
    await t.uow.run((r) => r.transfers.advance(n.id, 0, { state: "send_unseen", unseenAt: NOW }, { at: NOW, data: {} }));
    expect((await t.uow.run((r) => r.transfers.get(n.id)))?.unseenAt).toEqual(NOW);
  });
});

describe("transfers: one transfer at a time pays a request (migration 0025)", () => {
  async function link(): Promise<string> {
    const id = newId();
    await t.owner`insert into payment_links (id, user_id, slug, amount, status, created_at) values (${id}, ${BOB}, ${id.slice(-8)}, 20000000, 'open', ${NOW})`;
    return id;
  }

  it("linkInFlight is true for any state but failed, and false for a link nothing pays or a failed one", async () => {
    const linkId = await link();
    expect(await t.uow.run((r) => r.transfers.linkInFlight(linkId))).toBe(false);
    const n = await make({ linkId }, { linkId });
    expect(await t.uow.run((r) => r.transfers.linkInFlight(linkId))).toBe(true);
    await t.uow.run((r) => r.transfers.advance(n.id, 0, { state: "sending", sendingAt: NOW }, { at: NOW, data: {} }));
    expect(await t.uow.run((r) => r.transfers.linkInFlight(linkId))).toBe(true);
    await t.uow.run((r) => r.transfers.advance(n.id, 1, { state: "failed" }, { at: NOW, data: {} }));
    expect(await t.uow.run((r) => r.transfers.linkInFlight(linkId))).toBe(false);
    expect(await t.uow.run((r) => r.transfers.linkInFlight(newId()))).toBe(false);
  });

  it("a second live transfer for one link is refused by the database; a failed one frees it; no link is unlimited", async () => {
    const linkId = await link();
    const first = await make({ linkId }, { linkId });
    expect(await dbError(make({ linkId }, { linkId }))).toMatch(/transfers_link_in_flight_idx/);
    await t.uow.run((r) => r.transfers.advance(first.id, 0, { state: "failed" }, { at: NOW, data: {} }));
    await make({ linkId }, { linkId });
    // Transfers without a link are not constrained.
    await make();
    await make();
  });

  it("getLinkForUpdate returns the owner's link only, and holds the row until the transaction ends", async () => {
    const linkId = await link();
    expect((await t.uow.run((r) => r.links.getLinkForUpdate(BOB, linkId)))?.id).toBe(linkId);
    expect(await t.uow.run((r) => r.links.getLinkForUpdate(ADA, linkId))).toBeNull();
    let order = "";
    await t.uow.run(async (r) => {
      await r.links.getLinkForUpdate(BOB, linkId);
      const other = t.uow.run(async (r2) => {
        await r2.links.getLinkForUpdate(BOB, linkId);
        order += "second";
      });
      await new Promise((res) => setTimeout(res, 300));
      order += "first,";
      void other;
    });
    await new Promise((res) => setTimeout(res, 300));
    expect(order).toBe("first,second");
  });
});
