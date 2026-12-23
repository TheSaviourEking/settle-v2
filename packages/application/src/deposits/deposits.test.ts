import { ok, parseUsd, usd, unknown as unknownOutcome, type Chain, type Usd } from "@settle/contracts";
import { userAvailable } from "@settle/domain";
import { createFakeChain, FixedClock, type FakeChain } from "@settle/fakes";
import { pushKeys, pushOn, useTestDb } from "@settle/persistence/testing";
import type { ChainObserver, Logger, ObservedTransfer, RandomSource, UnitOfWork } from "@settle/ports";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { createIntent } from "../links/intents.js";
import { listActivity } from "../receipts/receipts.js";
import { closeLink, createLink, listLinks } from "../links/links.js";
import { pollDeposits, type PollDeps } from "./observe.js";
import { DEPOSIT_HINT_TOPIC, enqueueDepositHint, handleDepositHint, parseDepositHint, type DepositDeps } from "./recordDeposit.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const ADA_ADDR = "0xab12ab12ab12ab12ab12ab12ab12ab12ab12ab12";
const BOB_ADDR = "0xcd34cd34cd34cd34cd34cd34cd34cd34cd34cd34";
const STRANGER = "0x9999999999999999999999999999999999999999";
const NOW = new Date("2026-11-16T10:00:00Z");
const RETRY = { retryAfterMs: 30_000 };

const cryptoRandom: RandomSource = {
  bytes: (n) => new Uint8Array(randomBytes(n)),
  digits: (n) => Array.from(randomBytes(n), (b) => String(b % 10)).join(""),
};

async function setup(): Promise<void> {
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
    (${`user:${ADA}:available`}, 'user_available', 'credit'),
    (${`user:${BOB}:available`}, 'user_available', 'credit'),
    ('holder:fake:acct-ada:USDC', 'holder', 'debit'), ('holder:fake:acct-ada:USDT', 'holder', 'debit'),
    ('holder:fake:acct-bob:USDC', 'holder', 'debit'), ('holder:fake:acct-bob:USDT', 'holder', 'debit')`;
}

let chain: FakeChain;
let clock: FixedClock;
beforeEach(async () => {
  chain = createFakeChain();
  clock = new FixedClock(NOW);
  await setup();
});

const quietLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quietLog };
const deps = (over: Partial<DepositDeps> = {}): DepositDeps => ({
  uow: t.uow,
  clock,
  observer: chain,
  random: cryptoRandom,
  payable: [{ chain: "base", asset: "USDC" }],
  log: quietLog,
  reporter: { capture: () => {}, message: () => {} },
  ...over,
});
const pollDeps = (over: Partial<PollDeps> = {}): PollDeps => ({ uow: t.uow, clock, observer: chain, ...over });
const hint = (txHash: string, firstSeenAt = NOW, c: Chain = "base") => ({ chain: c, txHash, firstSeenAt });

/** The fake chain with some methods replaced (spreading the class instance would drop its methods). */
const observerWith = (over: Partial<ChainObserver>): ChainObserver => ({
  head: (c) => chain.head(c),
  txReceipt: (c, h) => chain.txReceipt(c, h),
  transfersInTx: (c, h) => chain.transfersInTx(c, h),
  transfersTo: (c, a, f) => chain.transfersTo(c, a, f),
  tokenBalances: (c, a, b) => chain.tokenBalances(c, a, b),
  ...over,
});
const balance = (userId: string) => t.uow.run((r) => r.ledger.balance(userAvailable(userId)));
const count = async (sql: string): Promise<number> => {
  const [row] = await t.owner.unsafe<{ n: number }[]>(`select count(*)::int as n from ${sql}`);
  return row?.n ?? -1;
};
async function confirmed(to: string, amount: Usd, extra: Partial<Omit<ObservedTransfer, "amount">> = {}): Promise<ObservedTransfer> {
  const e = await chain.emit({ ...extra, to, amount });
  await chain.confirm(e.txHash, 12);
  return e;
}

describe("handleDepositHint", () => {
  it("queues a push with the email, for someone with push on", async () => {
    await pushOn(t, ADA);
    const e = await confirmed(ADA_ADDR, parseUsd("10"));
    await handleDepositHint(deps(), hint(e.txHash));
    await handleDepositHint(deps(), hint(e.txHash));
    const [d] = await t.owner<{ id: string }[]>`select id from deposits`;
    expect(await pushKeys(t)).toEqual([`paid:${d?.id}`]);
    expect(await count("outbox where topic = 'notify.payment_received'")).toBe(1);
  });

  it("credits once under concurrent duplicate hints", async () => {
    const e = await confirmed(ADA_ADDR, parseUsd("10"));
    const results = await Promise.all(Array.from({ length: 10 }, () => handleDepositHint(deps(), hint(e.txHash))));
    expect(results).toEqual(Array.from({ length: 10 }, () => "credited"));
    expect(await balance(ADA)).toBe(parseUsd("10"));
    expect(await count("journal_entries")).toBe(1);
    expect(await count("deposits")).toBe(1);
    expect(await count("receipts")).toBe(1);
    expect(await count("outbox where topic = 'notify.payment_received'")).toBe(1);
    // A later replay is still a no-op.
    expect(await handleDepositHint(deps(), hint(e.txHash.toUpperCase().replace("0X", "0x")))).toBe("credited");
    expect(await balance(ADA)).toBe(parseUsd("10"));
    expect(await count("journal_entries")).toBe(1);
  });

  it("credits each transfer of a multi-transfer tx once, even concurrently", async () => {
    const txHash = `0x${randomBytes(32).toString("hex")}`;
    await chain.emit({ to: ADA_ADDR, amount: parseUsd("3"), txHash, logIndex: 1, blockNumber: 5n });
    await chain.emit({ to: BOB_ADDR, amount: parseUsd("4"), txHash, logIndex: 2, blockNumber: 5n });
    await chain.emit({ to: ADA_ADDR, amount: parseUsd("5"), txHash, logIndex: 3, blockNumber: 5n });
    await chain.emit({ to: STRANGER, amount: parseUsd("6"), txHash, logIndex: 4, blockNumber: 5n });
    await chain.confirm(txHash, 12);
    const results = await Promise.all(Array.from({ length: 6 }, () => handleDepositHint(deps(), hint(txHash))));
    expect(new Set(results)).toEqual(new Set(["credited"]));
    expect(await balance(ADA)).toBe(parseUsd("8"));
    expect(await balance(BOB)).toBe(parseUsd("4"));
    expect(await count("deposits")).toBe(3);
    expect(await count("receipts")).toBe(3);
    const keys = await t.owner<{ idempotency_key: string }[]>`select idempotency_key from journal_entries order by 1`;
    expect(keys.map((k) => k.idempotency_key)).toEqual([1, 2, 3].map((i) => `deposit:base:${txHash}:${i}`));
  });

  it("credits dust below one cent to the ledger, with no receipt, notification or activity", async () => {
    const before = await listActivity({ uow: t.uow }, ADA);
    for (const micros of [1n, 9_999n]) {
      const e = await confirmed(ADA_ADDR, usd(micros));
      expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("credited");
    }
    expect(await balance(ADA)).toBe(10_000n);
    expect(await count("journal_entries")).toBe(2);
    expect(await count("deposits where status = 'credited'")).toBe(2);
    expect(await count("receipts")).toBe(0);
    expect(await count("outbox where topic = 'notify.payment_received'")).toBe(0);
    expect(await listActivity({ uow: t.uow }, ADA)).toEqual(before);
    // One cent is a payment again: receipt, notification and activity.
    const cent = await confirmed(ADA_ADDR, usd(10_000n));
    expect(await handleDepositHint(deps(), hint(cent.txHash))).toBe("credited");
    expect(await count("receipts")).toBe(1);
    expect(await count("outbox where topic = 'notify.payment_received'")).toBe(1);
    expect(await listActivity({ uow: t.uow }, ADA)).toHaveLength(before.length + 1);
  });

  it("waits for confirmations", async () => {
    const e = await chain.emit({ to: ADA_ADDR, amount: parseUsd("10") });
    await chain.confirm(e.txHash, 11);
    expect(await handleDepositHint(deps(), hint(e.txHash))).toEqual(RETRY);
    expect(await count("journal_entries")).toBe(0);
    expect(await count("deposits")).toBe(0);
    expect(await count("outbox")).toBe(0); // no self re-enqueue: the worker defers the message
    await chain.confirm(e.txHash, 12);
    expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("credited");
    expect(await balance(ADA)).toBe(parseUsd("10"));
  });

  it("uses each chain's required confirmations", async () => {
    const e = await chain.emit({ to: ADA_ADDR, amount: parseUsd("10"), chain: "bsc" });
    await t.owner`insert into wallet_addresses (chain, address, user_id, provider_account_id) values ('bsc', ${ADA_ADDR}, ${ADA}, 'acct-ada')`;
    const bscDeps = deps({ payable: [{ chain: "bsc", asset: "USDC" }] });
    // The fake knows no bsc tokens, so stub the asset in: only the confirmation gate is under test.
    const withAsset: ChainObserver = {
      head: chain.head.bind(chain),
      txReceipt: chain.txReceipt.bind(chain),
      transfersTo: chain.transfersTo.bind(chain),
      tokenBalances: chain.tokenBalances.bind(chain),
      transfersInTx: async (c, h) => {
        const r = await chain.transfersInTx(c, h);
        if (r.kind !== "ok" || r.value === "not_found") return r;
        return ok(r.value.map((x) => ({ ...x, asset: "USDC" as const, amount: parseUsd("10") })));
      },
    };
    await chain.confirm(e.txHash, 14);
    expect(await handleDepositHint({ ...bscDeps, observer: withAsset }, hint(e.txHash, NOW, "bsc"))).toEqual(RETRY);
    await chain.confirm(e.txHash, 15);
    expect(await handleDepositHint({ ...bscDeps, observer: withAsset }, hint(e.txHash, NOW, "bsc"))).toBe("credited");
  });

  it("drops vanished unconfirmed transfer", async () => {
    const e = await chain.emit({ to: ADA_ADDR, amount: parseUsd("10") });
    expect(await handleDepositHint(deps(), hint(e.txHash))).toEqual(RETRY);
    await chain.vanish(e.txHash);
    clock.advance(29 * 60_000);
    expect(await handleDepositHint(deps(), hint(e.txHash))).toEqual(RETRY);
    clock.advance(60_000); // 30 minutes after first seen
    expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("ignored");
    expect(await count("deposits")).toBe(0);
    expect(await count("journal_entries")).toBe(0);
    expect(await balance(ADA)).toBe(0n);
  });

  it("not_found: defers while the hint is young, ignores it after 30 minutes", async () => {
    const missing = `0x${"ee".repeat(32)}`;
    expect(await handleDepositHint(deps(), hint(missing))).toEqual(RETRY);
    clock.advance(30 * 60_000 - 1);
    expect(await handleDepositHint(deps(), hint(missing))).toEqual(RETRY);
    clock.advance(1);
    expect(await handleDepositHint(deps(), hint(missing))).toBe("ignored");
  });

  it("defers when the observer is inconclusive, and never credits on it", async () => {
    const e = await confirmed(ADA_ADDR, parseUsd("10"));
    await chain.failNextLookup();
    expect(await handleDepositHint(deps(), hint(e.txHash))).toEqual(RETRY);
    expect(await count("deposits")).toBe(0);
    const rejecting = observerWith({ transfersInTx: async () => ({ kind: "rejected" as const, code: "X", message: "x" }) });
    expect(await handleDepositHint(deps({ observer: rejecting }), hint(e.txHash))).toEqual(RETRY);
    // A rejection is never proof of absence: it defers forever, unlike not_found.
    clock.advance(31 * 60_000);
    expect(await handleDepositHint(deps({ observer: rejecting }), hint(e.txHash))).toEqual(RETRY);
    clock.advance(24 * 60 * 60_000);
    expect(await handleDepositHint(deps({ observer: rejecting }), hint(e.txHash))).toEqual(RETRY);
    const inconclusive: ChainObserver = observerWith({ transfersInTx: async () => unknownOutcome("timeout") });
    expect(await handleDepositHint(deps({ observer: inconclusive }), hint(e.txHash))).toEqual(RETRY);
    expect(await count("deposits")).toBe(0);
  });

  it("fails closed on a malformed confirmation count", async () => {
    const e = await confirmed(ADA_ADDR, parseUsd("10"));
    for (const bad of [Number.NaN, undefined, 12.5, Number.POSITIVE_INFINITY, "12"]) {
      const stub = observerWith({
        transfersInTx: async (c, h) => {
          const r = await chain.transfersInTx(c, h);
          if (r.kind !== "ok" || r.value === "not_found") return r;
          return ok(r.value.map((x) => ({ ...x, confirmations: bad as unknown as number })));
        },
      });
      expect(await handleDepositHint(deps({ observer: stub }), hint(e.txHash)), String(bad)).toEqual(RETRY);
    }
    expect(await count("deposits")).toBe(0);
    expect(await count("journal_entries")).toBe(0);
  });

  it("skips intents whose link is no longer open", async () => {
    const intentDeps = { uow: t.uow, clock, payable: [{ chain: "base" as const, asset: "USDC" as const }] };
    const linkDeps = { uow: t.uow, clock, random: cryptoRandom };
    await createLink(linkDeps, ADA, { note: "dinner" });
    const [link] = await listLinks(linkDeps, ADA);
    const onLink = await createIntent(intentDeps, { username: "ada", slug: link?.slug ?? "", payerName: "Closed Link", amount: parseUsd("10") });
    clock.advance(1000);
    const plain = await createIntent(intentDeps, { username: "ada", payerName: "No Link", amount: parseUsd("10") });
    if (onLink.kind !== "ok" || plain.kind !== "ok") throw new Error("intent setup failed");
    await closeLink(linkDeps, ADA, link?.id ?? "");
    const e = await confirmed(ADA_ADDR, parseUsd("10"));
    expect(await handleDepositHint(deps(), hint(e.txHash, clock.now()))).toBe("credited");
    const [r] = await t.owner`select payer_name, intent_id, link_id from receipts`;
    expect(r).toEqual({ payer_name: "No Link", intent_id: plain.value.intentId, link_id: null });
    const [i] = await t.owner<{ status: string }[]>`select status from payer_intents where id = ${onLink.value.intentId}`;
    expect(i?.status).toBe("open");
  });

  it("partial confirmation: credits the confirmed transfer and defers for the rest", async () => {
    const txHash = `0x${"ab".repeat(32)}`;
    const transfer = (logIndex: number, to: string, confirmations: number): ObservedTransfer => ({
      chain: "base",
      txHash,
      logIndex,
      tokenContract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      asset: "USDC",
      from: STRANGER,
      to,
      rawAmount: 2_000_000n,
      amount: usd(2_000_000n),
      blockNumber: 100n,
      confirmations,
    });
    let view = [transfer(0, ADA_ADDR, 12), transfer(1, BOB_ADDR, 3)];
    const stub: ChainObserver = observerWith({ transfersInTx: async () => ok(view) });
    expect(await handleDepositHint(deps({ observer: stub }), hint(txHash))).toEqual(RETRY);
    expect(await balance(ADA)).toBe(parseUsd("2"));
    expect(await balance(BOB)).toBe(0n);
    view = [transfer(0, ADA_ADDR, 20), transfer(1, BOB_ADDR, 12)];
    expect(await handleDepositHint(deps({ observer: stub }), hint(txHash))).toBe("credited");
    expect(await balance(ADA)).toBe(parseUsd("2"));
    expect(await balance(BOB)).toBe(parseUsd("2"));
  });

  it("does not credit unsupported token", async () => {
    const e = await confirmed(ADA_ADDR, usd(5_000_000n), { tokenContract: `0x${"ab".repeat(20)}` });
    expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("ignored");
    expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("ignored");
    const rows = await t.owner`select status, asset, amount, raw_amount, entry_key from deposits`;
    expect(rows).toEqual([{ status: "unsupported", asset: null, amount: null, raw_amount: "5000000", entry_key: null }]);
    expect(await count("journal_entries")).toBe(0);
    expect(await count("receipts")).toBe(0);
    expect(await count("outbox")).toBe(0);
    expect(await balance(ADA)).toBe(0n);
  });

  it("does not credit a known asset that is not enabled", async () => {
    const e = await confirmed(ADA_ADDR, parseUsd("10"));
    expect(await handleDepositHint(deps({ payable: [{ chain: "base", asset: "USDT" }] }), hint(e.txHash))).toBe("ignored");
    const rows = await t.owner`select status, asset, amount from deposits`;
    expect(rows).toEqual([{ status: "unsupported", asset: "USDC", amount: "10000000" }]);
    // Same unique key: enabling it later does not credit it automatically.
    expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("ignored");
    expect(await balance(ADA)).toBe(0n);
    expect(await count("journal_entries")).toBe(0);
  });

  it("ignores transfers that are not to a user, and malformed hashes", async () => {
    const e = await confirmed(STRANGER, parseUsd("10"));
    expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("ignored");
    expect(await handleDepositHint(deps(), hint("0x1234"))).toBe("ignored");
    expect(await handleDepositHint(deps(), hint("not a hash"))).toBe("ignored");
    expect(await count("deposits")).toBe(0);
  });

  it("matches mixed-case recipient", async () => {
    const e = await confirmed(ADA_ADDR, parseUsd("10"));
    // An observer that reports the checksum-cased address, as some indexers and providers do.
    const checksummed: ChainObserver = {
      head: chain.head.bind(chain),
      txReceipt: chain.txReceipt.bind(chain),
      transfersTo: chain.transfersTo.bind(chain),
      tokenBalances: chain.tokenBalances.bind(chain),
      transfersInTx: async (c, h) => {
        const r = await chain.transfersInTx(c, h);
        if (r.kind !== "ok" || r.value === "not_found") return r;
        return ok(r.value.map((x) => ({ ...x, to: `0x${x.to.slice(2).toUpperCase()}` })));
      },
    };
    const upperHash = `0x${e.txHash.slice(2).toUpperCase()}`;
    expect(await handleDepositHint(deps({ observer: checksummed }), hint(upperHash))).toBe("credited");
    expect(await balance(ADA)).toBe(parseUsd("10"));
    const [row] = await t.owner<{ tx_hash: string; to_address: string }[]>`select tx_hash, to_address from deposits`;
    expect(row).toEqual({ tx_hash: e.txHash, to_address: ADA_ADDR });
  });

  it("attaches the matching intent's payer name to the receipt", async () => {
    const intentDeps = { uow: t.uow, clock, payable: [{ chain: "base" as const, asset: "USDC" as const }] };
    const linkDeps = { uow: t.uow, clock, random: cryptoRandom };
    await createLink(linkDeps, ADA, { amount: parseUsd("25") });
    const [link] = await listLinks(linkDeps, ADA);
    clock.advance(1000);
    // Older than Hans's, same amount, but another payee's: never matches Ada's deposit.
    const bobs = await createIntent(intentDeps, { username: "bob", payerName: "Bob Payer", amount: parseUsd("25") });
    const other = await createIntent(intentDeps, { username: "ada", payerName: "Wrong Amount", amount: parseUsd("24") });
    const hans = await createIntent(intentDeps, { username: "ada", slug: link?.slug ?? "", payerName: "Hans Becker", amount: parseUsd("25") });
    clock.advance(1000);
    const later = await createIntent(intentDeps, { username: "ada", payerName: "Later Payer", amount: parseUsd("25") });
    if (hans.kind !== "ok" || later.kind !== "ok" || other.kind !== "ok" || bobs.kind !== "ok") throw new Error("intent setup failed");

    clock.advance(60_000);
    const e = await confirmed(ADA_ADDR, parseUsd("25"));
    expect(await handleDepositHint(deps(), hint(e.txHash, clock.now()))).toBe("credited");

    const [receipt] = await t.owner`select payer_name, intent_id, link_id, amount, user_id from receipts`;
    expect(receipt).toEqual({ payer_name: "Hans Becker", intent_id: hans.value.intentId, link_id: link?.id, amount: "25000000", user_id: ADA });
    const intents = await t.owner<{ id: string; status: string }[]>`select id, status from payer_intents order by created_at, id`;
    expect(Object.fromEntries(intents.map((i) => [i.id, i.status]))).toEqual({
      [other.value.intentId]: "open",
      [hans.value.intentId]: "matched",
      [later.value.intentId]: "open",
      [bobs.value.intentId]: "open",
    });
    const [l] = await t.owner<{ status: string }[]>`select status from payment_links where id = ${link?.id ?? ""}`;
    expect(l?.status).toBe("paid");

    const [msg] = await t.owner<{ key: string; payload: Record<string, unknown> }[]>`
      select key, payload from outbox where topic = 'notify.payment_received'`;
    const [dep] = await t.owner<{ id: string }[]>`select id from deposits`;
    expect(msg?.key).toBe(`deposit:${dep?.id}`);
    expect(msg?.payload).toEqual({ userId: ADA, depositId: dep?.id, serial: expect.stringMatching(/^STL-/), amount: "25000000", payerName: "Hans Becker" });

    // The next $25 matches the next-oldest open intent, which is not on a link.
    const e2 = await confirmed(ADA_ADDR, parseUsd("25"));
    expect(await handleDepositHint(deps(), hint(e2.txHash, clock.now()))).toBe("credited");
    const names = await t.owner<{ payer_name: string }[]>`select payer_name from receipts order by created_at, payer_name`;
    expect(names.map((n) => n.payer_name).sort()).toEqual(["Hans Becker", "Later Payer"]);
  });

  it("does not match an intent outside its window or for another amount", async () => {
    const intentDeps = { uow: t.uow, clock, payable: [{ chain: "base" as const, asset: "USDC" as const }] };
    const i = await createIntent(intentDeps, { username: "ada", payerName: "Late", amount: parseUsd("10") });
    if (i.kind !== "ok") throw new Error("intent setup failed");
    const short = await confirmed(ADA_ADDR, parseUsd("9.999999"));
    expect(await handleDepositHint(deps(), hint(short.txHash, clock.now()))).toBe("credited");
    clock.advance(2 * 60 * 60_000 + 1); // just past the window
    const late = await confirmed(ADA_ADDR, parseUsd("10"));
    expect(await handleDepositHint(deps(), hint(late.txHash, clock.now()))).toBe("credited");
    const rows = await t.owner<{ payer_name: string | null; intent_id: string | null }[]>`select payer_name, intent_id from receipts`;
    expect(rows).toEqual([{ payer_name: null, intent_id: null }, { payer_name: null, intent_id: null }]);
    const [intent] = await t.owner<{ status: string }[]>`select status from payer_intents`;
    expect(intent?.status).toBe("open");
  });

  it("a payment from another Settle user's wallet is a send: credited, no intent, no refund, and no receipt until a send explains it", async () => {
    const intentDeps = { uow: t.uow, clock, payable: [{ chain: "base" as const, asset: "USDC" as const }] };
    const i = await createIntent(intentDeps, { username: "ada", payerName: "Hans", amount: parseUsd("10") });
    if (i.kind !== "ok") throw new Error("intent setup failed");
    // Bob's send has not recorded its transaction yet (no transfer row at all here).
    const e = await confirmed(ADA_ADDR, parseUsd("10"), { from: BOB_ADDR });
    expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("credited");
    expect(await balance(ADA)).toBe(parseUsd("10"));
    const [intent] = await t.owner<{ status: string }[]>`select status from payer_intents where id = ${i.value.intentId}`;
    expect(intent?.status).toBe("open");
    expect(await count("receipts")).toBe(0);
    expect(await count("outbox where topic = 'notify.payment_received'")).toBe(0);
    const [d] = await t.owner<{ from_settle: boolean }[]>`select from_settle from deposits`;
    expect(d?.from_settle).toBe(true);
  });

  it("a payment from an outside wallet still matches its intent", async () => {
    const intentDeps = { uow: t.uow, clock, payable: [{ chain: "base" as const, asset: "USDC" as const }] };
    const i = await createIntent(intentDeps, { username: "ada", payerName: "Hans", amount: parseUsd("10") });
    if (i.kind !== "ok") throw new Error("intent setup failed");
    const e = await confirmed(ADA_ADDR, parseUsd("10"), { from: STRANGER });
    expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("credited");
    const [r] = await t.owner<{ payer_name: string | null; intent_id: string | null }[]>`select payer_name, intent_id from receipts`;
    expect(r).toEqual({ payer_name: "Hans", intent_id: i.value.intentId });
    const [msg] = await t.owner<{ payload: Record<string, unknown> }[]>`select payload from outbox where topic = 'notify.payment_received'`;
    expect(msg?.payload).not.toHaveProperty("via");
    const [d] = await t.owner<{ from_settle: boolean }[]>`select from_settle from deposits`;
    expect(d?.from_settle).toBe(false);
  });

  it("matches on the time the transfer was first seen, not the time it was credited", async () => {
    const intentDeps = { uow: t.uow, clock, payable: [{ chain: "base" as const, asset: "USDC" as const }] };
    const i = await createIntent(intentDeps, { username: "ada", payerName: "Just In Time", amount: parseUsd("10") });
    if (i.kind !== "ok") throw new Error("intent setup failed");
    const seenAt = new Date(NOW.getTime() + 2 * 60 * 60_000 - 1000); // a second before the window closes
    clock.advance(2 * 60 * 60_000 + 5 * 60_000); // credited after it closed
    const e = await confirmed(ADA_ADDR, parseUsd("10"));
    expect(await handleDepositHint(deps(), hint(e.txHash, seenAt))).toBe("credited");
    const [r] = await t.owner<{ payer_name: string }[]>`select payer_name from receipts`;
    expect(r?.payer_name).toBe("Just In Time");
  });

  it("deposit with no intent still credits, receipt has null payer", async () => {
    const e = await confirmed(ADA_ADDR, parseUsd("7.5"));
    expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("credited");
    const [r] = await t.owner`select payer_name, intent_id, link_id, amount from receipts`;
    expect(r).toEqual({ payer_name: null, intent_id: null, link_id: null, amount: "7500000" });
    expect(await balance(ADA)).toBe(parseUsd("7.5"));
  });

  it("two concurrent deposits never match the same intent", async () => {
    const intentDeps = { uow: t.uow, clock, payable: [{ chain: "base" as const, asset: "USDC" as const }] };
    const i = await createIntent(intentDeps, { username: "ada", payerName: "Only Once", amount: parseUsd("10") });
    if (i.kind !== "ok") throw new Error("intent setup failed");
    const txs = await Promise.all([confirmed(ADA_ADDR, parseUsd("10")), confirmed(ADA_ADDR, parseUsd("10"))]);
    for (const e of txs) await chain.confirm(e.txHash, 12);
    const results = await Promise.all(txs.flatMap((e) => [0, 1, 2].map(() => handleDepositHint(deps(), hint(e.txHash)))));
    expect(new Set(results)).toEqual(new Set(["credited"]));
    const rows = await t.owner<{ payer_name: string | null }[]>`select payer_name from receipts order by payer_name nulls last`;
    expect(rows).toEqual([{ payer_name: "Only Once" }, { payer_name: null }]);
    expect(await balance(ADA)).toBe(parseUsd("20"));
  });

  it("a lost intent claim is no match: the deposit still credits, without the payer name", async () => {
    const intentDeps = { uow: t.uow, clock, payable: [{ chain: "base" as const, asset: "USDC" as const }] };
    const i = await createIntent(intentDeps, { username: "ada", payerName: "Taken", amount: parseUsd("10") });
    if (i.kind !== "ok") throw new Error("intent setup failed");
    const [stale] = await t.uow.run((r) => r.deposits.openIntents(ADA, parseUsd("10")));
    if (!stale) throw new Error("no candidate");
    // Another transaction matched it after this one read its candidates (a stale READ COMMITTED read).
    await t.owner`update payer_intents set status = 'matched' where id = ${i.value.intentId}`;
    const staleUow: UnitOfWork = {
      run: (fn) => t.uow.run((r) => fn({ ...r, deposits: { ...r.deposits, openIntents: async () => [stale] } })),
    };
    const e = await confirmed(ADA_ADDR, parseUsd("10"));
    expect(await handleDepositHint(deps({ uow: staleUow }), hint(e.txHash))).toBe("credited");
    const rows = await t.owner`select payer_name, intent_id from receipts`;
    expect(rows).toEqual([{ payer_name: null, intent_id: null }]);
    expect(await balance(ADA)).toBe(parseUsd("10"));
  });

  it("retries the receipt serial on collision", async () => {
    // Two serials' worth of identical bytes, then a different one.
    const same = [1, 2, 3, 4, 5, 6, 7, 8];
    const queue = [...same, ...same, 9, 10, 11, 12, 1, 2, 3, 4];
    const scripted: RandomSource = {
      bytes: (n) => {
        const head = queue.splice(0, n);
        return Uint8Array.from([...head, ...randomBytes(n - head.length)]);
      },
      digits: cryptoRandom.digits,
    };
    const a = await confirmed(ADA_ADDR, parseUsd("1"));
    const b = await confirmed(ADA_ADDR, parseUsd("2"));
    expect(await handleDepositHint(deps({ random: scripted }), hint(a.txHash))).toBe("credited");
    expect(await handleDepositHint(deps({ random: scripted }), hint(b.txHash))).toBe("credited");
    const serials = await t.owner<{ serial: string }[]>`select serial from receipts order by amount`;
    expect(serials.map((s) => s.serial)).toEqual(["STL-1234-5678", "STL-9ABC-1234"]);
  });

  it("parses hint payloads strictly", () => {
    const at = "2026-11-16T10:00:00.000Z";
    expect(parseDepositHint({ chain: "base", txHash: "0xab", firstSeenAt: at })).toEqual({
      chain: "base",
      txHash: "0xab",
      firstSeenAt: new Date(at),
    });
    for (const bad of [null, "x", {}, { chain: "tron", txHash: "0xab", firstSeenAt: at }, { chain: "base", txHash: 1, firstSeenAt: at },
      { chain: "base", txHash: "0xab", firstSeenAt: "yesterday" }, { chain: "base", txHash: "0xab" }]) {
      expect(parseDepositHint(bad)).toBeNull();
    }
  });
});

describe("the receive threshold (D8, D20): flagged, never held", () => {
  const LIMITS = {
    tiers: {
      "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" },
      "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" },
      "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" },
    },
  };
  beforeEach(async () => {
    await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
      values ('limit_tiers', 1, ${t.owner.json(LIMITS)}, '1970-01-01', 'seed', 'test')`;
  });
  const cases = () => t.owner<{ user_id: string; kind: string; subject_id: string; status: string }[]>`select user_id, kind, subject_id, status from compliance_cases`;
  const receive = async (amount: string, extra: Partial<Omit<ObservedTransfer, "amount">> = {}, to = ADA_ADDR) => {
    const e = await confirmed(to, parseUsd(amount), extra);
    expect(await handleDepositHint(deps(), hint(e.txHash))).toBe("credited");
  };

  it("a tier 1 receive over inDailyUsd is credited in full and immediately available", async () => {
    await receive("1500");
    expect(await balance(ADA)).toBe(parseUsd("1500"));
    expect(await count("receipts")).toBe(1);
    expect(await count("outbox where topic = 'notify.payment_received'")).toBe(1);
    expect(await cases()).toEqual([{ user_id: ADA, kind: "receive_over_threshold", subject_id: "2026-11-16", status: "open" }]);
  });

  it("crossing the receive threshold opens one case and still credits", async () => {
    await receive("600");
    expect(await cases()).toEqual([]);
    await receive("600");
    await receive("100");
    expect(await balance(ADA)).toBe(parseUsd("1300"));
    expect(await cases()).toEqual([{ user_id: ADA, kind: "receive_over_threshold", subject_id: "2026-11-16", status: "open" }]);
    expect(await count("receive_notices")).toBe(1);
    // The next Lagos day starts again.
    clock.advance(86_400_000);
    await receive("1001");
    expect((await cases()).map((c) => c.subject_id)).toEqual(["2026-11-16", "2026-11-17"]);
  });

  it("a send credit does not count toward the receive threshold", async () => {
    await receive("1500", { from: BOB_ADDR });
    await receive("100");
    expect(await balance(ADA)).toBe(parseUsd("1600"));
    expect(await cases()).toEqual([]);
  });

  it("a redelivered hint opens the case a failed first try missed, once", async () => {
    const broken: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) => fn({ ...r, compliance: { ...r.compliance, markReceiveNotice: async () => Promise.reject(new Error("down")) } })),
    };
    const e = await confirmed(ADA_ADDR, parseUsd("1500"));
    expect(await handleDepositHint(deps({ uow: broken }), hint(e.txHash))).toBe("credited");
    expect(await cases()).toEqual([]);
    // The same hint again: nothing is credited twice, and the check runs again.
    await handleDepositHint(deps(), hint(e.txHash));
    await handleDepositHint(deps(), hint(e.txHash));
    expect(await balance(ADA)).toBe(parseUsd("1500"));
    expect(await cases()).toHaveLength(1);
    expect(await count("receive_notices")).toBe(1);
  });

  it("a redelivered hint for a send credit still opens nothing", async () => {
    const e = await confirmed(ADA_ADDR, parseUsd("1500"), { from: BOB_ADDR });
    await handleDepositHint(deps(), hint(e.txHash));
    await handleDepositHint(deps(), hint(e.txHash));
    expect(await cases()).toEqual([]);
  });

  it.each([
    [2, "9999", "2"],
    [3, "49999", "2"],
  ] as const)("a tier %i user is flagged only past that tier's threshold, once", async (tier, first, second) => {
    await t.owner`update users set tier = ${tier} where id = ${ADA}`;
    await receive(first);
    expect(await cases()).toEqual([]);
    await receive(second);
    expect(await cases()).toHaveLength(1);
    await receive("5000");
    expect(await cases()).toHaveLength(1);
  });

  it("the threshold is the tier's at the time of the credit", async () => {
    await receive("900");
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    await receive("200");
    expect(await cases()).toEqual([]);
  });

  it("receipts count by Lagos day: 22:30Z and 23:30Z fall on two days", async () => {
    clock = new FixedClock(new Date("2026-11-16T22:30:00Z"));
    await receive("600");
    clock = new FixedClock(new Date("2026-11-16T23:30:00Z"));
    await receive("600");
    expect(await cases()).toEqual([]);
    await receive("500");
    expect((await cases()).map((c) => c.subject_id)).toEqual(["2026-11-17"]);
  });

  it("a redelivered hint counts its own Lagos day only, not the day after", async () => {
    clock = new FixedClock(new Date("2026-11-16T22:30:00Z"));
    const first = await confirmed(ADA_ADDR, parseUsd("600"));
    expect(await handleDepositHint(deps(), hint(first.txHash))).toBe("credited");
    clock = new FixedClock(new Date("2026-11-16T23:30:00Z"));
    await receive("600");
    expect(await cases()).toEqual([]);
    // The first hint again, after the second credit: 600 + 600 spans two Lagos days.
    await handleDepositHint(deps(), hint(first.txHash));
    expect(await balance(ADA)).toBe(parseUsd("1200"));
    expect(await cases()).toEqual([]);
    expect(await count("receive_notices")).toBe(0);
  });

  it("credits handled side by side open one case", async () => {
    const txs = [];
    for (let i = 0; i < 3; i++) txs.push((await confirmed(ADA_ADDR, parseUsd("600"))).txHash);
    expect(await Promise.all(txs.map((x) => handleDepositHint(deps(), hint(x))))).toEqual(["credited", "credited", "credited"]);
    expect(await balance(ADA)).toBe(parseUsd("1800"));
    expect(await cases()).toHaveLength(1);
    expect(await count("receive_notices")).toBe(1);
  });

  it("a failure to open the case never undoes or delays the credit", async () => {
    const broken: UnitOfWork = {
      run: (fn) =>
        t.uow.run((r) => fn({ ...r, compliance: { ...r.compliance, markReceiveNotice: async () => Promise.reject(new Error("down")) } })),
    };
    const reported: unknown[] = [];
    const e = await confirmed(ADA_ADDR, parseUsd("1500"));
    expect(await handleDepositHint(deps({ uow: broken, reporter: { capture: (err) => void reported.push(err), message: () => {} } }), hint(e.txHash))).toBe("credited");
    expect(await balance(ADA)).toBe(parseUsd("1500"));
    expect(await cases()).toEqual([]);
    expect(reported).toHaveLength(1);
    // The day's next credit opens the case it missed.
    await receive("1");
    expect(await cases()).toHaveLength(1);
  });
});

describe("pollDeposits", () => {
  type Call = { addresses: string[]; fromBlock: bigint };
  const spy = (inner: ChainObserver = chain) => {
    const calls: Call[] = [];
    const observer: ChainObserver = {
      head: inner.head.bind(inner),
      transfersInTx: inner.transfersInTx.bind(inner),
      txReceipt: inner.txReceipt.bind(inner),
      tokenBalances: inner.tokenBalances.bind(inner),
      transfersTo: async (c, addresses, fromBlock) => {
        calls.push({ addresses: [...addresses].sort(), fromBlock });
        return inner.transfersTo(c, addresses, fromBlock);
      },
    };
    return { observer, calls };
  };
  const cursor = async (): Promise<string | undefined> => {
    const [r] = await t.owner<{ block: string }[]>`select block::text from chain_cursors where chain = 'base'`;
    return r?.block;
  };
  const hints = () =>
    t.owner<{ key: string; payload: { chain: string; txHash: string; firstSeenAt: string } }[]>`
      select key, payload from outbox where topic = ${DEPOSIT_HINT_TOPIC} order by created_at, key`;

  it("starts at startBlock when there is no cursor, never at 0", async () => {
    await chain.setHead(1000n);
    const { observer, calls } = spy();
    expect(await pollDeposits(pollDeps({ observer }), "base", { startBlock: 900n })).toEqual({ hinted: 0, cursor: 988n });
    expect(calls).toEqual([{ addresses: [ADA_ADDR, BOB_ADDR], fromBlock: 900n }]);
    expect(await cursor()).toBe("988");
    await pollDeposits(pollDeps({ observer }), "base", { startBlock: 900n });
    expect(calls[1]?.fromBlock).toBe(989n);
  });

  it("enqueues one deposit.hint per transaction with firstSeenAt", async () => {
    const txHash = `0x${randomBytes(32).toString("hex")}`;
    const a = await chain.emit({ to: ADA_ADDR, amount: parseUsd("1") });
    await chain.emit({ to: ADA_ADDR, amount: parseUsd("2"), txHash, logIndex: 0, blockNumber: 9n });
    await chain.emit({ to: BOB_ADDR, amount: parseUsd("3"), txHash, logIndex: 1, blockNumber: 9n });
    await chain.emit({ to: STRANGER, amount: parseUsd("4") });
    expect(await pollDeposits(pollDeps(), "base", { startBlock: 1n })).toMatchObject({ hinted: 2 });
    expect(await hints()).toEqual(
      [
        [a.txHash, a.blockNumber],
        [txHash, 9n],
      ]
        .map(([h, b]) => ({ key: `poll:base:${h}:${b}`, payload: { chain: "base", txHash: h, firstSeenAt: NOW.toISOString() } }))
        .sort((x, y) => (x.key < y.key ? -1 : 1)),
    );
  });

  it("rescans the overlap without duplicating hints, and never moves the cursor backwards", async () => {
    await chain.setHead(500n);
    await pollDeposits(pollDeps(), "base", { startBlock: 400n });
    expect(await cursor()).toBe("488");
    const e = await chain.emit({ to: ADA_ADDR, amount: parseUsd("1") }); // block 501, 1 confirmation
    await pollDeposits(pollDeps(), "base", { startBlock: 400n });
    expect(await cursor()).toBe("489");
    clock.advance(60_000);
    await pollDeposits(pollDeps(), "base", { startBlock: 400n }); // overlap sees it again
    const hs = await hints();
    expect(hs).toHaveLength(1);
    expect(hs[0]?.payload.firstSeenAt).toBe(NOW.toISOString()); // the first sighting wins

    await chain.setHead(100n); // a lagging node reports a lower head
    await pollDeposits(pollDeps(), "base", { startBlock: 400n });
    expect(await cursor()).toBe("489");
    expect(e.blockNumber).toBe(501n);
  });

  it("leaves the cursor when the observer is inconclusive", async () => {
    await chain.setHead(500n);
    await pollDeposits(pollDeps(), "base", { startBlock: 400n });
    await chain.emit({ to: ADA_ADDR, amount: parseUsd("1") });
    await chain.setHead(700n);
    await chain.failNextLookup();
    expect(await pollDeposits(pollDeps(), "base", { startBlock: 400n })).toBe("unknown");
    expect(await cursor()).toBe("488");
    expect(await hints()).toHaveLength(0);
    const rejecting = observerWith({ transfersTo: async () => ({ kind: "rejected" as const, code: "X", message: "x" }) });
    expect(await pollDeposits(pollDeps({ observer: rejecting }), "base", { startBlock: 400n })).toBe("unknown");
    expect(await cursor()).toBe("488");
  });

  it("keeps the cursor at or above startBlock - 1 on a young chain", async () => {
    await chain.setHead(5n);
    expect(await pollDeposits(pollDeps(), "base", { startBlock: 3n })).toEqual({ hinted: 0, cursor: 2n });
    expect(await cursor()).toBe("2");
  });

  it("keys webhook hints by tx and poller hints by tx and block", async () => {
    const h = `0x${"cd".repeat(32)}`;
    await t.uow.run(async (r) => {
      expect(await enqueueDepositHint(r.outbox, { source: "hook", chain: "base", txHash: h.toUpperCase().replace("0X", "0x"), firstSeenAt: NOW })).toBe(true);
      expect(await enqueueDepositHint(r.outbox, { source: "hook", chain: "base", txHash: h, firstSeenAt: new Date(NOW.getTime() + 1) })).toBe(true);
      expect(await enqueueDepositHint(r.outbox, { source: "poll", chain: "base", txHash: h, blockNumber: 7n, firstSeenAt: NOW })).toBe(true);
      expect(await enqueueDepositHint(r.outbox, { source: "poll", chain: "base", txHash: h, blockNumber: 7n, firstSeenAt: NOW })).toBe(true);
      expect(await enqueueDepositHint(r.outbox, { source: "poll", chain: "base", txHash: h, blockNumber: 8n, firstSeenAt: NOW })).toBe(true);
      expect(await enqueueDepositHint(r.outbox, { source: "hook", chain: "base", txHash: "0xnope", firstSeenAt: NOW })).toBe(false);
    });
    expect((await hints()).map((x) => x.key).sort()).toEqual([`hook:base:${h}`, `poll:base:${h}:7`, `poll:base:${h}:8`]);
  });

  it("a webhook hint that went ignored does not block a later poller hint", async () => {
    const txHash = `0x${randomBytes(32).toString("hex")}`;
    await t.uow.run((r) => enqueueDepositHint(r.outbox, { source: "hook", chain: "base", txHash, firstSeenAt: clock.now() }));
    const [hook] = await hints();
    const hookHint = parseDepositHint(hook?.payload);
    if (!hookHint) throw new Error("bad hint");
    clock.advance(30 * 60_000); // still in the mempool
    expect(await handleDepositHint(deps(), hookHint)).toBe("ignored");

    await chain.emit({ to: ADA_ADDR, amount: parseUsd("10"), txHash }); // finally mined
    await chain.confirm(txHash, 12);
    await pollDeposits(pollDeps(), "base", { startBlock: 1n });
    const poll = (await hints()).find((x) => x.key.startsWith("poll:"));
    const pollHint = parseDepositHint(poll?.payload);
    if (!pollHint) throw new Error("no poller hint");
    expect(await handleDepositHint(deps(), pollHint)).toBe("credited");
    expect(await balance(ADA)).toBe(parseUsd("10"));
  });

  it("a poller hint ignored at block N does not block a re-sighting at block M", async () => {
    const txHash = `0x${randomBytes(32).toString("hex")}`;
    const first = await chain.emit({ to: ADA_ADDR, amount: parseUsd("10"), txHash });
    await pollDeposits(pollDeps(), "base", { startBlock: 1n });
    const [n] = await hints();
    const atN = parseDepositHint(n?.payload);
    if (!atN) throw new Error("bad hint");
    await chain.vanish(txHash); // reorged out
    clock.advance(30 * 60_000);
    expect(await handleDepositHint(deps(), atN)).toBe("ignored");

    await chain.setHead(first.blockNumber + 5n);
    const again = await chain.emit({ to: ADA_ADDR, amount: parseUsd("10"), txHash }); // mined again, later block
    expect(again.blockNumber).toBeGreaterThan(first.blockNumber);
    await chain.confirm(txHash, 12);
    await pollDeposits(pollDeps(), "base", { startBlock: 1n });
    const keys = (await hints()).map((x) => x.key).sort();
    expect(keys).toEqual([`poll:base:${txHash}:${first.blockNumber}`, `poll:base:${txHash}:${again.blockNumber}`]);
    const m = (await hints()).find((x) => x.key.endsWith(`:${again.blockNumber}`));
    const atM = parseDepositHint(m?.payload);
    if (!atM) throw new Error("bad hint");
    expect(await handleDepositHint(deps(), atM)).toBe("credited");
    expect(await handleDepositHint(deps(), atN)).toBe("credited"); // a replay of the old one is a no-op
    expect(await balance(ADA)).toBe(parseUsd("10"));
    expect(await count("journal_entries")).toBe(1);
  });

  it("poll then hint for same tx credits once", async () => {
    const e = await chain.emit({ to: ADA_ADDR, amount: parseUsd("10") });
    await pollDeposits(pollDeps(), "base", { startBlock: 1n });
    const [h] = await hints();
    const parsed = parseDepositHint(h?.payload);
    if (!parsed) throw new Error("bad hint payload");
    expect(await handleDepositHint(deps(), parsed)).toEqual(RETRY);
    await chain.confirm(e.txHash, 12);
    await pollDeposits(pollDeps(), "base", { startBlock: 1n });
    // The poller's hint, a webhook hint and a manual replay, all at once.
    const results = await Promise.all([
      handleDepositHint(deps(), parsed),
      handleDepositHint(deps(), hint(e.txHash, new Date(NOW.getTime() + 5000))),
      handleDepositHint(deps(), hint(e.txHash.toUpperCase().replace("0X", "0x"))),
    ]);
    expect(results).toEqual(["credited", "credited", "credited"]);
    expect(await hints()).toHaveLength(1);
    expect(await balance(ADA)).toBe(parseUsd("10"));
    expect(await count("receipts")).toBe(1);
    expect(await count("outbox where topic = 'notify.payment_received'")).toBe(1);
  });
});
