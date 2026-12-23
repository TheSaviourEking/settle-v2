import { newId, usd } from "@settle/contracts";
import {
  adjustmentEntry,
  holder,
  networkCostEntry,
  payoutCompleteEntry,
  payoutLateSentEntry,
  payoutReleaseEntry,
  payoutReserveEntry,
  payoutSentEntry,
  statementTotals,
  transferCompleteEntry,
  transferReserveEntry,
  transferSentEntry,
} from "@settle/domain";
import { depositAt, journalAt, payoutRow, transferRow, useTestDb } from "@settle/persistence/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { queueStatements, STATEMENT_BATCH, statementFor, statementNotice } from "./statements.js";
import { NOTIFY_STATEMENT } from "./queue.js";

const t = useTestDb();
let ada: string;
let bob: string;
/** 10:00 Lagos on 22 December 2026. */
const NOW = new Date("2026-12-22T09:00:00Z");
const M = 1_000_000n;
const HOLDER = holder("fake", "acct", "USDC");

async function user(username: string, o: { created?: string; email?: boolean } = {}): Promise<string> {
  const id = newId();
  await t.owner`insert into users (id, username, display_name, created_at) values (${id}, ${username}, ${username}, ${o.created ?? "2026-08-01T00:00:00Z"})`;
  if (o.email !== false) await t.owner`insert into contacts (kind, value, user_id) values ('email', ${`${username}@example.com`}, ${id})`;
  else await t.owner`insert into contacts (kind, value, user_id) values ('phone', ${`+23480${Math.floor(Math.random() * 1e8)}`}, ${id})`;
  return id;
}

beforeEach(async () => {
  ada = await user("ada");
  bob = await user("bob");
});

const read = (userId: string, month: string, now = NOW) => t.uow.run((r) => statementFor(r, userId, month, now));
const post = (at: string, d: Parameters<typeof journalAt>[2]) => journalAt(t.owner, at, d);
const paid = (at: string, userId: string, dollars: bigint, over: { fromSettle?: boolean; payoutId?: string } = {}) =>
  depositAt(t.owner, at, { userId, amount: dollars * M, ...over });

/** October as the design draws it: opening $1,423.50, closing $1,848.45. */
async function october(userId: string): Promise<void> {
  await depositAt(t.owner, "2026-09-10T10:00:00Z", { userId, amount: 1_423_500_000n });
  for (let i = 0; i < 8; i++) await paid(`2026-10-0${i + 1}T10:00:00Z`, userId, 300n);
  await paid("2026-10-20T10:00:00Z", userId, 540n);
  await paid("2026-10-21T10:00:00Z", userId, 300n, { fromSettle: true });
  const po = await payoutRow(t.owner, userId, 2_500n * M);
  const p = { payoutId: po, userId, amount: usd(2_500n * M) };
  await post("2026-10-25T10:00:00Z", payoutReserveEntry(p));
  await post("2026-10-25T10:01:00Z", payoutCompleteEntry({ ...p, holderKey: HOLDER, feeUsd: usd(20n * M) }));
  await post("2026-10-25T10:01:00Z", networkCostEntry({ payoutId: po, holderKey: HOLDER, feeUsd: usd(3_000n) }));
  const tr = await transferRow(t.owner, userId, "send", bob);
  await post("2026-10-28T10:00:00Z", transferReserveEntry({ transferId: tr, userId, amount: usd(314_800_000n), buffer: usd(500_000n) }));
  await post("2026-10-28T10:00:01Z", transferSentEntry({ transferId: tr, userId, holderKey: HOLDER, amount: usd(314_800_000n) }));
  await post("2026-10-28T10:00:02Z", transferCompleteEntry({ transferId: tr, userId, holderKey: HOLDER, buffer: usd(500_000n), actualFee: usd(250_000n) }));
}

describe("statementFor", () => {
  it("reads the month from the ledger, a row for each kind of movement", async () => {
    await october(ada);
    expect(await read(ada, "2026-10")).toEqual({
      opening: 1_423_500_000n,
      paidIn: { count: 9, total: 2_940n * M },
      receivedFromPeople: 300n * M,
      cashedOut: 2_500n * M,
      cashOutReturned: 0n,
      cashOutReturnedLater: 0n,
      returnedLaterMonth: false,
      sent: 314_800_000n,
      withdrawn: 0n,
      networkFees: 250_000n,
      broughtOver: 0n,
      adjustments: null,
      closing: 1_848_450_000n,
    });
  });

  it("an adjustment appears as its own row, and a withdrawal is not a send", async () => {
    await october(ada);
    await post("2026-10-29T10:00:00Z", adjustmentEntry({ template: "credit_user", userId: ada, holderKey: HOLDER, amount: usd(10n * M) }, newId()));
    const w = await transferRow(t.owner, ada, "withdraw");
    await post("2026-10-30T10:00:00Z", transferReserveEntry({ transferId: w, userId: ada, amount: usd(8n * M), buffer: usd(300_000n) }));
    await post("2026-10-30T10:00:01Z", transferSentEntry({ transferId: w, userId: ada, holderKey: HOLDER, amount: usd(8n * M) }));
    const s = await read(ada, "2026-10");
    expect(s).toMatchObject({ adjustments: 10n * M, withdrawn: 8n * M, sent: 314_800_000n, paidIn: { count: 9, total: 2_940n * M }, closing: 1_850_450_000n });
    // The withdrawal's fee is still reserved: not spent yet, so still in the closing balance.
    expect(s?.networkFees).toBe(250_000n);
  });

  it("23:59:59.999 Lagos belongs to the month, 00:00:00.000 to the next; December runs into January", async () => {
    await paid("2026-10-31T22:59:59.999Z", ada, 1n);
    await paid("2026-10-31T23:00:00.000Z", ada, 2n);
    await paid("2026-12-31T22:59:59.999Z", ada, 4n);
    await paid("2026-12-31T23:00:00.000Z", ada, 8n);
    const later = new Date("2027-02-02T00:00:00Z");
    expect(await read(ada, "2026-10", later)).toMatchObject({ opening: 0n, paidIn: { count: 1, total: M }, closing: M });
    expect(await read(ada, "2026-11", later)).toMatchObject({ opening: M, paidIn: { count: 1, total: 2n * M }, closing: 3n * M });
    expect(await read(ada, "2026-12", later)).toMatchObject({ opening: 3n * M, paidIn: { count: 1, total: 4n * M }, closing: 7n * M });
    expect(await read(ada, "2027-01", later)).toMatchObject({ opening: 7n * M, paidIn: { count: 1, total: 8n * M }, closing: 15n * M });
  });

  it("a cash-out reserved in one month and returned in the next nets to nothing in both", async () => {
    await paid("2026-09-01T10:00:00Z", ada, 500n);
    const po = await payoutRow(t.owner, ada, 100n * M);
    const p = { payoutId: po, userId: ada, amount: usd(100n * M) };
    await post("2026-10-31T10:00:00Z", payoutReserveEntry(p));
    await post("2026-11-01T10:00:00Z", payoutReleaseEntry(p));
    for (const month of ["2026-10", "2026-11"]) {
      expect(await read(ada, month)).toMatchObject({ opening: 500n * M, cashedOut: 0n, cashOutReturned: 0n, paidIn: { count: 0, total: 0n }, closing: 500n * M });
    }
  });

  it("a cash-out reserved in one month and settled in the next is out in the month it settles", async () => {
    await paid("2026-09-01T10:00:00Z", ada, 500n);
    const po = await payoutRow(t.owner, ada, 100n * M);
    const p = { payoutId: po, userId: ada, amount: usd(100n * M) };
    await post("2026-10-31T10:00:00Z", payoutReserveEntry(p));
    await post("2026-11-01T10:00:00Z", payoutCompleteEntry({ ...p, holderKey: HOLDER, feeUsd: usd(0n) }));
    expect(await read(ada, "2026-10")).toMatchObject({ cashedOut: 0n, closing: 500n * M });
    expect(await read(ada, "2026-11")).toMatchObject({ opening: 500n * M, cashedOut: 100n * M, closing: 400n * M });
  });

  it("money back from a cash-out: nothing in the month it left, its own row in a later one", async () => {
    await paid("2026-09-01T10:00:00Z", ada, 500n);
    const same = await payoutRow(t.owner, ada, 40n * M);
    await post("2026-10-02T10:00:00Z", payoutReserveEntry({ payoutId: same, userId: ada, amount: usd(40n * M) }));
    await post("2026-10-02T11:00:00Z", payoutSentEntry({ payoutId: same, userId: ada, holderKey: HOLDER, amount: usd(40n * M) }));
    await paid("2026-10-03T10:00:00Z", ada, 40n, { payoutId: same });
    const crossing = await payoutRow(t.owner, ada, 100n * M);
    await post("2026-10-30T10:00:00Z", payoutReleaseEntry({ payoutId: crossing, userId: ada, amount: usd(100n * M) }));
    await post("2026-10-30T11:00:00Z", payoutLateSentEntry({ payoutId: crossing, userId: ada, holderKey: HOLDER, amount: usd(100n * M) }));
    await paid("2026-11-03T10:00:00Z", ada, 100n, { payoutId: crossing });
    expect(await read(ada, "2026-10")).toMatchObject({ cashedOut: 100n * M, cashOutReturned: 0n, paidIn: { count: 0, total: 0n } });
    expect(await read(ada, "2026-11")).toMatchObject({ cashedOut: 0n, cashOutReturned: 100n * M, paidIn: { count: 0, total: 0n }, closing: 500n * M });
  });

  it("money back before its cash-out is posted: from a later month, and out in the month it leaves", async () => {
    await paid("2026-09-01T10:00:00Z", ada, 500n);
    const po = await payoutRow(t.owner, ada, 100n * M);
    const p = { payoutId: po, userId: ada, amount: usd(100n * M) };
    await post("2026-10-30T10:00:00Z", payoutReleaseEntry(p));
    await paid("2026-10-31T10:00:00Z", ada, 100n, { payoutId: po });
    expect(await read(ada, "2026-10")).toMatchObject({ cashOutReturned: 0n, cashOutReturnedLater: 100n * M, cashedOut: 0n, closing: 600n * M });
    await post("2026-11-02T10:00:00Z", payoutLateSentEntry({ ...p, holderKey: HOLDER }));
    // October's totals do not move; November has the money leaving.
    expect(await read(ada, "2026-10")).toMatchObject({ cashOutReturned: 0n, cashOutReturnedLater: 100n * M, closing: 600n * M });
    expect(await read(ada, "2026-11")).toMatchObject({ opening: 600n * M, cashedOut: 100n * M, cashOutReturnedLater: 0n, closing: 500n * M });
  });

  it("names no month for money back until its cash-out is posted later, and was made in an earlier one", async () => {
    await paid("2026-08-01T10:00:00Z", ada, 500n);
    const po = await payoutRow(t.owner, ada, 100n * M);
    await t.owner`update payouts set created_at = '2026-09-30T10:00:00Z' where id = ${po}`;
    const p = { payoutId: po, userId: ada, amount: usd(100n * M) };
    await post("2026-09-30T10:00:00Z", payoutReserveEntry(p));
    await post("2026-10-30T10:00:00Z", payoutReleaseEntry(p));
    await paid("2026-10-31T10:00:00Z", ada, 100n, { payoutId: po });
    expect(await read(ada, "2026-10")).toMatchObject({ cashOutReturnedLater: 100n * M, returnedLaterMonth: false });
    await post("2026-11-02T10:00:00Z", payoutLateSentEntry({ ...p, holderKey: HOLDER }));
    expect(await read(ada, "2026-10")).toMatchObject({ cashOutReturnedLater: 100n * M, returnedLaterMonth: true });
  });

  it("is one person's money only", async () => {
    await october(ada);
    await paid("2026-10-02T10:00:00Z", bob, 7n);
    expect(await read(bob, "2026-10")).toMatchObject({ opening: 0n, paidIn: { count: 1, total: 7n * M }, sent: 0n, closing: 7n * M });
  });

  it("the current month, a later one, one before the account existed and a bad month are not there", async () => {
    const late = await user("late", { created: "2026-10-15T00:00:00Z" });
    for (const m of ["2026-12", "2027-01", "2026-09", "2026-13", "october", ""]) expect(await read(late, m), m).toBeNull();
    expect(await read(late, "2026-10")).toMatchObject({ opening: 0n, closing: 0n });
    expect(await read(newId(), "2026-10")).toBeNull();
  });

  it("a random history: each month opens where the last closed, and closes on the ledger", async () => {
    // A small fixed generator (numerical recipes): the same history every run.
    let seed = 7;
    const next = (n: number): number => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) % n;
    const months = ["2026-08", "2026-09", "2026-10", "2026-11"];
    const at = (m: number): string => `${months[m]}-${String(1 + next(27)).padStart(2, "0")}T12:00:00Z`;
    let withdrawals = 0;
    for (let i = 0; i < 60; i++) {
      const m = next(4);
      const later = Math.min(3, m + next(2));
      const amount = BigInt(1 + next(90_000_000));
      const what = next(5);
      if (what === 0) await depositAt(t.owner, at(m), { userId: ada, amount });
      else if (what === 1) await depositAt(t.owner, at(m), { userId: ada, amount, fromSettle: true });
      else if (what === 2) {
        const po = await payoutRow(t.owner, ada, amount);
        const p = { payoutId: po, userId: ada, amount: usd(amount) };
        await post(at(m), payoutReserveEntry(p));
        await post(at(later), next(2) === 0 ? payoutReleaseEntry(p) : payoutCompleteEntry({ ...p, holderKey: HOLDER, feeUsd: usd(0n) }));
      } else if (what === 3) {
        const send = next(2) === 0;
        if (!send) withdrawals++;
        const tr = send ? await transferRow(t.owner, ada, "send", bob) : await transferRow(t.owner, ada, "withdraw");
        const base = { transferId: tr, userId: ada, holderKey: HOLDER };
        await post(at(m), transferReserveEntry({ transferId: tr, userId: ada, amount: usd(amount), buffer: usd(300_000n) }));
        await post(at(later), transferSentEntry({ ...base, amount: usd(amount) }));
        await post(at(3), transferCompleteEntry({ ...base, buffer: usd(300_000n), actualFee: usd(BigInt(1 + next(400_000))) }));
      } else await post(at(m), adjustmentEntry({ template: next(2) === 0 ? "credit_user" : "debit_user", userId: ada, holderKey: HOLDER, amount: usd(amount) }, newId()));
    }
    expect(withdrawals).toBeGreaterThan(0);
    let withdrawn = 0n;
    let opening = 0n;
    for (const month of months) {
      const s = await read(ada, month);
      if (!s) throw new Error("no statement");
      expect(s.opening).toBe(opening);
      const moved = statementTotals(s);
      expect(s.opening + moved.in - moved.out).toBe(s.closing);
      const [row] = await t.owner<{ sum: string }[]>`
        select coalesce(-sum(p.amount), 0)::text as sum from postings p join journal_entries e on e.id = p.entry_id
        where p.account_key in (${`user:${ada}:available`}, ${`user:${ada}:reserved`})
          and e.created_at < ((${`${month}-01`}::date + interval '1 month')::timestamp at time zone 'Africa/Lagos')`;
      expect(s.closing).toBe(BigInt(row?.sum ?? "x"));
      opening = s.closing;
      withdrawn += s.withdrawn;
    }
    expect(withdrawn).toBeGreaterThan(0n);
  });
});

const queued = async () =>
  t.owner<{ key: string; payload: unknown }[]>`select key, payload from outbox where topic = ${NOTIFY_STATEMENT} order by key`;
const queue = (now: Date) => queueStatements({ uow: t.uow, clock: { now: () => now } });
/** 08:00 Lagos on 1 November. */
const FIRST = new Date("2026-11-01T07:00:00Z");

describe("queueStatements", () => {
  it("queues nothing before 08:00 Lagos on the 1st, then each person with movement once", async () => {
    await october(ada);
    expect(await queue(new Date("2026-11-01T06:59:59Z"))).toBe(0);
    expect(await queued()).toEqual([]);
    expect(await queue(FIRST)).toBe(1);
    expect(await queued()).toEqual([{ key: `statement:${ada}:2026-10`, payload: { userId: ada, month: "2026-10" } }]);
    // Again, a minute later, and after a restart: nothing more.
    expect(await queue(new Date(FIRST.getTime() + 61_000))).toBe(0);
    expect(await queue(new Date(FIRST.getTime() + 86_400_000))).toBe(0);
    expect(await queued()).toHaveLength(1);
  });

  it("catches up after downtime, for the month just ended only", async () => {
    await paid("2026-09-03T10:00:00Z", bob, 5n);
    await paid("2026-10-03T10:00:00Z", ada, 5n);
    expect(await queue(new Date("2026-11-05T12:00:00Z"))).toBe(1);
    expect((await queued()).map((q) => q.key)).toEqual([`statement:${ada}:2026-10`]);
  });

  it("queues to the end of the 7th, Lagos time, and nothing from the 8th", async () => {
    await october(ada);
    expect(await queue(new Date("2026-11-07T23:00:00.000Z"))).toBe(0);
    expect(await queue(new Date("2026-11-20T12:00:00Z"))).toBe(0);
    expect(await queued()).toEqual([]);
    expect(await queue(new Date("2026-11-07T22:59:59.999Z"))).toBe(1);
  });

  it("nobody with no movement, no email or the switch off; a released cash-out is no movement", async () => {
    const off = await user("off");
    const phone = await user("phone", { email: false });
    const idle = await user("idle");
    await paid("2026-09-01T10:00:00Z", idle, 500n);
    const po = await payoutRow(t.owner, idle, M);
    await post("2026-10-02T10:00:00Z", payoutReserveEntry({ payoutId: po, userId: idle, amount: usd(M) }));
    await post("2026-10-02T11:00:00Z", payoutReleaseEntry({ payoutId: po, userId: idle, amount: usd(M) }));
    for (const id of [off, phone]) await paid("2026-10-02T10:00:00Z", id, 5n);
    await t.uow.run((r) => r.accounts.setNotificationPrefs(off, { statement: false }, NOW));
    expect(await queue(FIRST)).toBe(0);
    expect(await queued()).toEqual([]);
    // The page still works for them.
    expect(await read(off, "2026-10")).toMatchObject({ closing: 5n * M });
    // The month is finished: switching on later does not send it.
    await t.uow.run((r) => r.accounts.setNotificationPrefs(off, { statement: true }, NOW));
    expect(await queue(new Date("2026-11-06T00:00:00Z"))).toBe(0);
  });

  it("queues 200 a minute, also with two workers", async () => {
    const ids: string[] = [];
    for (let i = 0; i < STATEMENT_BATCH + 5; i++) ids.push(await user(`u${i}`));
    for (const id of ids) await paid("2026-10-02T10:00:00Z", id, 1n);
    const both = await Promise.all([queue(FIRST), queue(FIRST)]);
    expect([...both].sort((a, b) => a - b)).toEqual([0, STATEMENT_BATCH]);
    expect(await queue(new Date(FIRST.getTime() + 59_000))).toBe(0);
    expect(await queue(new Date(FIRST.getTime() + 60_000))).toBe(5);
    expect(await queued()).toHaveLength(STATEMENT_BATCH + 5);
  });

  it("the month after is its own run", async () => {
    await paid("2026-10-03T10:00:00Z", ada, 5n);
    await paid("2026-11-03T10:00:00Z", ada, 5n);
    expect(await queue(FIRST)).toBe(1);
    expect(await queue(new Date("2026-12-01T07:00:00Z"))).toBe(1);
    expect((await queued()).map((q) => q.key)).toEqual([`statement:${ada}:2026-10`, `statement:${ada}:2026-11`]);
  });
});

describe("statementNotice", () => {
  const notice = (userId: string, month = "2026-10", now = FIRST) => statementNotice({ uow: t.uow, clock: { now: () => now } }, userId, month);

  it("gives the email its figures, to the person's own address", async () => {
    await october(ada);
    expect(await notice(ada)).toEqual({
      send: true,
      to: "ada@example.com",
      data: {
        month: "2026-10",
        paidIn: "2,940.00",
        paidCount: "9",
        people: "300.00",
        cashedOut: "2,500.00",
        returned: "",
        sent: "314.80",
        withdrawn: "",
        fees: "0.25",
        adjustment: "",
        in: "3,240.00",
        out: "2,815.05",
      },
    });
  });

  it("is too late from the 8th, however long ago it was queued", async () => {
    await october(ada);
    expect(await notice(ada, "2026-10", new Date("2026-11-07T22:59:59.999Z"))).toMatchObject({ send: true });
    expect(await notice(ada, "2026-10", new Date("2026-11-07T23:00:00.000Z"))).toEqual({ send: false, reason: "too_late" });
  });

  it("has nothing to say about a month where every row is nothing: dust only, or a cash-out sent and refunded", async () => {
    await depositAt(t.owner, "2026-10-02T10:00:00Z", { userId: ada, amount: 9_999n });
    expect(await notice(ada)).toEqual({ send: false, reason: "nothing_moved" });
    await paid("2026-09-01T10:00:00Z", bob, 500n);
    const po = await payoutRow(t.owner, bob, 100n * M);
    await post("2026-10-02T10:00:00Z", payoutReserveEntry({ payoutId: po, userId: bob, amount: usd(100n * M) }));
    await post("2026-10-02T11:00:00Z", payoutSentEntry({ payoutId: po, userId: bob, holderKey: HOLDER, amount: usd(100n * M) }));
    await paid("2026-10-03T10:00:00Z", bob, 100n, { payoutId: po });
    expect(await notice(bob)).toEqual({ send: false, reason: "nothing_moved" });
    // Both are still pages.
    expect(await read(bob, "2026-10")).toMatchObject({ closing: 500n * M });
  });

  it("leaves a balance brought over out of the email, its totals included, while the page keeps it", async () => {
    const carried = (userId: string, amount: bigint) =>
      post("2026-10-01T10:00:00Z", { ...adjustmentEntry({ template: "credit_user", userId, holderKey: HOLDER, amount: usd(amount) }, newId()), kind: "opening_balance", idempotencyKey: `opening:${userId}`, cause: { userId } });
    await carried(ada, 40n * M);
    expect(await notice(ada)).toEqual({ send: false, reason: "nothing_moved" });
    await paid("2026-10-03T10:00:00Z", ada, 5n);
    const sent = await notice(ada);
    expect(sent).toMatchObject({ send: true, data: { paidIn: "5.00", in: "5.00", out: "0.00" } });
    expect(sent.send && sent.data).not.toHaveProperty("brought");
    expect(JSON.stringify(sent)).not.toContain("40.00");
    expect(await read(ada, "2026-10")).toMatchObject({ broughtOver: 40n * M, closing: 45n * M });
  });

  it("reads the switch and the address when sending", async () => {
    await october(ada);
    await t.uow.run((r) => r.accounts.setNotificationPrefs(ada, { statement: false }, NOW));
    expect(await notice(ada)).toEqual({ send: false, reason: "turned_off" });
    await t.uow.run((r) => r.accounts.setNotificationPrefs(ada, { statement: true, hideAmounts: true }, NOW));
    expect(await notice(ada)).toMatchObject({ send: true, data: { month: "2026-10", hideAmounts: "true" } });
    const hidden = await notice(ada);
    expect(hidden.send && Object.keys(hidden.data).sort()).toEqual(["hideAmounts", "month"]);
    expect(await notice(ada, "2026-12")).toEqual({ send: false, reason: "no_statement" });
    await t.owner`delete from contacts where user_id = ${ada}`;
    expect(await notice(ada)).toEqual({ send: false, reason: "no_email" });
  });
});
