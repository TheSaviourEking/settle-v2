import { describe, expect, it } from "vitest";
import { usd, type JournalDraft } from "@settle/contracts";
import { depositEntry, holder, IdempotencyConflictError, userAvailable } from "@settle/domain";
import type { UnitOfWork } from "@settle/ports";
import { useTestDb } from "../test/harness.js";

const ctx = useTestDb();

const HASH = "0x" + "cd".repeat(32);
const USER = userAvailable("u1");
const HOLDER = holder("p", "acc", "USDC");

const deposit = (amount = 400_000_000n): JournalDraft =>
  depositEntry({
    userId: "u1",
    provider: "p",
    providerAccountId: "acc",
    asset: "USDC",
    chain: "base",
    txHash: HASH,
    logIndex: 0,
    amount: usd(amount),
  });

async function ensureDepositAccounts(uow: UnitOfWork): Promise<void> {
  await uow.run(async (r) => {
    await r.ledger.ensureAccount(USER, "user_available");
    await r.ledger.ensureAccount(HOLDER, "holder");
  });
}

describe("LedgerRepo", () => {
  it("posts a balanced deposit and projects balances", async () => {
    const { uow } = ctx;
    await ensureDepositAccounts(uow);
    const res = await uow.run((r) => r.ledger.post(deposit()));
    expect(res.created).toBe(true);
    await uow.run(async (r) => {
      expect(await r.ledger.balance(USER)).toBe(400_000_000n);
      expect(await r.ledger.balance(HOLDER)).toBe(400_000_000n);
      const lines = await r.ledger.entriesFor(USER, 10);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ entryId: res.entryId, kind: "deposit", amount: 400_000_000n });
      expect(lines[0]?.cause).toEqual({ chain: "base", txHash: HASH, logIndex: "0" });
    });
  });

  it("exists says whether an account exists", async () => {
    const { uow } = ctx;
    expect(await uow.run((r) => r.ledger.exists(HOLDER))).toBe(false);
    await ensureDepositAccounts(uow);
    expect(await uow.run((r) => r.ledger.exists(HOLDER))).toBe(true);
    expect(await uow.run((r) => r.ledger.exists(userAvailable("u2")))).toBe(false);
  });

  it("entry reads a posted entry back as stored", async () => {
    const { uow } = ctx;
    await ensureDepositAccounts(uow);
    const { entryId } = await uow.run((r) => r.ledger.post(deposit()));
    const d = deposit();
    expect(await uow.run((r) => r.ledger.entry(entryId))).toEqual({
      kind: d.kind,
      idempotencyKey: d.idempotencyKey,
      cause: d.cause,
      postings: [...d.postings].sort((a, b) => (a.accountKey < b.accountKey ? -1 : 1)),
    });
    expect(await uow.run((r) => r.ledger.entry("0192f0a0-0000-7000-8000-0000000000ff"))).toBeNull();
    expect(await uow.run((r) => r.ledger.entry("nope"))).toBeNull();
  });

  it("round-trips amounts beyond Number precision exactly", async () => {
    const { uow } = ctx;
    await ensureDepositAccounts(uow);
    const big = 2n ** 64n + 1n;
    await uow.run((r) => r.ledger.post(deposit(big)));
    expect(await uow.run((r) => r.ledger.balance(USER))).toBe(big);
  });

  it("same idempotency key is a no-op", async () => {
    const { uow } = ctx;
    await ensureDepositAccounts(uow);
    const first = await uow.run((r) => r.ledger.post(deposit()));
    const second = await uow.run((r) => r.ledger.post(deposit()));
    expect(second).toEqual({ entryId: first.entryId, created: false });
    expect(await uow.run((r) => r.ledger.balance(USER))).toBe(400_000_000n);
  });

  it("concurrent posts with the same key create one entry", async () => {
    const { uow, db } = ctx;
    await ensureDepositAccounts(uow);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => uow.run((r) => r.ledger.post(deposit()))),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.entryId)).size).toBe(1);
    const [row] = await db.$client`select count(*)::int as n from journal_entries`;
    expect(row?.n).toBe(1);
    expect(await uow.run((r) => r.ledger.balance(USER))).toBe(400_000_000n);
  });

  it("concurrent distinct entries on shared accounts lose no balance updates", async () => {
    const { uow } = ctx;
    await ensureDepositAccounts(uow);
    const drafts = Array.from({ length: 20 }, (_, i): JournalDraft => ({
      // Any kind but adjustment, which needs an approved adjustments row (0036).
      kind: "opening_balance",
      idempotencyKey: `adj:${i}`,
      // Alternate posting order so naive insertion order would lock balance rows in opposite orders.
      postings: i % 2
        ? [{ accountKey: HOLDER, amount: 1_000n }, { accountKey: USER, amount: -1_000n }]
        : [{ accountKey: USER, amount: -1_000n }, { accountKey: HOLDER, amount: 1_000n }],
      cause: {},
    }));
    await Promise.all(drafts.map((d) => uow.run((r) => r.ledger.post(d))));
    await uow.run(async (r) => {
      expect(await r.ledger.balance(USER)).toBe(20_000n);
      expect(await r.ledger.balance(HOLDER)).toBe(20_000n);
      expect(await r.ledger.entriesFor(USER, 5)).toHaveLength(5);
    });
  });

  it("rejects an unbalanced draft before touching the database", async () => {
    const { uow } = ctx;
    await ensureDepositAccounts(uow);
    const bad: JournalDraft = { ...deposit(), postings: [{ accountKey: USER, amount: 5n }] };
    await expect(uow.run((r) => r.ledger.post(bad))).rejects.toThrow(/sum to 5/);
  });

  it("rejects postings to an account that does not exist", async () => {
    const { uow } = ctx;
    await expect(uow.run((r) => r.ledger.post(deposit()))).rejects.toThrow();
    const [row] = await ctx.db.$client`select count(*)::int as n from journal_entries`;
    expect(row?.n).toBe(0);
  });

  it("ensureAccount refuses to change an existing account's kind", async () => {
    const { uow } = ctx;
    await ensureDepositAccounts(uow);
    await expect(uow.run((r) => r.ledger.ensureAccount(USER, "holder"))).rejects.toThrow(/kind/);
  });

  it("database rejects an unbalanced entry inserted directly", async () => {
    const { uow, db } = ctx;
    await ensureDepositAccounts(uow);
    await expect(
      db.$client.begin(async (tx) => {
        const [e] = await tx`insert into journal_entries (id, kind, idempotency_key, cause)
          values (gen_random_uuid(), 'opening_balance', 'raw', '{}') returning id`;
        await tx`insert into postings (entry_id, account_key, amount) values (${e?.id}, ${USER}, 5)`;
      }),
    ).rejects.toThrow(/unbalanced/);
  });

  it("a committed entry is closed: a balanced pair of postings added later is rejected", async () => {
    const { uow, db, owner } = ctx;
    await ensureDepositAccounts(uow);
    const { entryId } = await uow.run((r) => r.ledger.post(deposit()));
    const addPair = (sql: typeof db.$client) =>
      sql.begin(async (tx) => {
        await tx`insert into postings (entry_id, account_key, amount) values (${entryId}, ${USER}, -7), (${entryId}, ${HOLDER}, 7)`;
      });
    await expect(addPair(db.$client)).rejects.toThrow(/committed journal entry/);
    await expect(addPair(owner)).rejects.toThrow(/committed journal entry/); // binds the owner too
    expect(await uow.run((r) => r.ledger.balance(USER))).toBe(400_000_000n);
    const [row] = await owner`select count(*)::int as n from postings where entry_id = ${entryId}`;
    expect(row?.n).toBe(2);
  });

  it("an entry's transaction id is the inserting transaction's, whatever the caller sends", async () => {
    const { uow, db } = ctx;
    await ensureDepositAccounts(uow);
    // A forged created_txid (here a far-future one) cannot reopen the entry later.
    await expect(
      db.$client.begin(async (tx) => {
        const [e] = await tx`insert into journal_entries (id, kind, idempotency_key, cause, created_txid)
          values (gen_random_uuid(), 'opening_balance', 'forged', '{}', '99999999'::xid8) returning id, created_txid = pg_current_xact_id() as mine`;
        expect(e?.["mine"]).toBe(true);
        await tx`insert into postings (entry_id, account_key, amount) values (${e?.["id"]}, ${USER}, -1), (${e?.["id"]}, ${HOLDER}, 1)`;
      }),
    ).resolves.toBeUndefined();
  });

  it("app role cannot update postings", async () => {
    const { uow, db } = ctx;
    await ensureDepositAccounts(uow);
    await uow.run((r) => r.ledger.post(deposit()));
    await expect(db.$client`update postings set amount = amount * 2`).rejects.toThrow(/permission denied/);
    await expect(db.$client`delete from journal_entries`).rejects.toThrow(/permission denied/);
    await expect(db.$client`update account_balances set sum = 0`).rejects.toThrow(/permission denied/);
  });

  it("app connects as a login role that cannot escape to a superuser", async () => {
    const { db } = ctx;
    const [who] = await db.$client`select session_user as s`;
    expect(who?.s).toBe("settle_app_login");
    const [after] = await db.$client.begin(async (tx) => {
      await tx`set local role none`;
      return tx`select current_user as u, (select rolsuper from pg_roles where rolname = current_user) as su`;
    });
    expect(after).toEqual({ u: "settle_app_login", su: false });
  });

  it("app role cannot shadow postings with a temp table to commit an unbalanced entry", async () => {
    const { uow, db } = ctx;
    await ensureDepositAccounts(uow);
    await expect(
      db.$client.begin(async (tx) => {
        await tx`create temp table postings (entry_id uuid, amount numeric)`;
        const [e] = await tx`insert into journal_entries (id, kind, idempotency_key, cause)
          values (gen_random_uuid(), 'opening_balance', 'shadow', '{}') returning id`;
        await tx`insert into public.postings (entry_id, account_key, amount) values (${e?.id}, ${USER}, 5)`;
        await tx`set constraints all immediate`;
      }),
    ).rejects.toThrow();
    const [row] = await ctx.owner`select count(*)::int as n from journal_entries`;
    expect(row?.n).toBe(0);
  });

  it("balance check ignores a shadowing temp table even for the owner", async () => {
    const { uow, owner } = ctx;
    await ensureDepositAccounts(uow);
    await expect(
      owner.begin(async (tx) => {
        await tx`create temp table postings (entry_id uuid, amount numeric)`;
        const [e] = await tx`insert into public.journal_entries (id, kind, idempotency_key, cause)
          values (gen_random_uuid(), 'opening_balance', 'shadow', '{}') returning id`;
        await tx`insert into public.postings (entry_id, account_key, amount) values (${e?.id}, ${USER}, 5)`;
        await tx`set constraints all immediate`;
      }),
    ).rejects.toThrow(/unbalanced/);
  });

  it("replaying an idempotency key with a different payload throws IdempotencyConflictError", async () => {
    const { uow } = ctx;
    await ensureDepositAccounts(uow);
    await uow.run((r) => r.ledger.post(deposit()));
    await expect(uow.run((r) => r.ledger.post(deposit(1n)))).rejects.toThrow(IdempotencyConflictError);
    await expect(uow.run((r) => r.ledger.post({ ...deposit(), kind: "opening_balance" }))).rejects.toThrow(
      IdempotencyConflictError,
    );
    const reordered = { ...deposit(), postings: [...deposit().postings].reverse() };
    expect((await uow.run((r) => r.ledger.post(reordered))).created).toBe(false);
    expect(await uow.run((r) => r.ledger.balance(USER))).toBe(400_000_000n);
  });
});
