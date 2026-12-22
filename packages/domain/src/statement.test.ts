import { usd, type JournalDraft } from "@settle/contracts";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { userAvailable, userReserved } from "./ledger/accounts.js";
import { adjustmentEntry } from "./ledger/adjustmentEntries.js";
import { depositEntry } from "./ledger/entry.js";
import {
  networkCostEntry,
  payoutCompleteEntry,
  payoutLateSentEntry,
  payoutReleaseEntry,
  payoutReserveEntry,
  payoutSentEntry,
} from "./ledger/payoutEntries.js";
import { transferCompleteEntry, transferReleaseEntry, transferReserveEntry, transferSentEntry } from "./ledger/transferEntries.js";
import {
  lagosMonth,
  lagosMonthOf,
  assertReconciles,
  hasMovement,
  StatementError,
  statementSendEnds,
  statementMonth,
  statementDue,
  statementOf,
  statementTotals,
  wholeCents,
  type Statement,
  type StatementMovement,
} from "./statement.js";

const U = "u1";
const HOLDER = "holder:p:a:USDC";

/** What the entry did to the person's money: credit-positive over their two accounts. */
const netOf = (d: JournalDraft): bigint =>
  -d.postings.filter((p) => p.accountKey === userAvailable(U) || p.accountKey === userReserved(U)).reduce((s, p) => s + p.amount, 0n);

const move = (d: JournalDraft, over: Partial<StatementMovement> = {}): StatementMovement => ({
  kind: d.kind,
  net: netOf(d),
  payoutId: d.cause["payoutId"] ?? null,
  transferKind: d.kind.startsWith("transfer_") ? "send" : null,
  deposit: d.kind === "deposit" ? { fromPerson: false, refundOf: null } : null,
  ...over,
});

const deposit = (amount: bigint, n = 0) =>
  depositEntry({ userId: U, provider: "p", providerAccountId: "a", asset: "USDC", chain: "base", txHash: `0x${n.toString(16).padStart(64, "0")}`, logIndex: 0, amount: usd(amount) });
const payout = { payoutId: "po1", userId: U, amount: usd(100_000_000n) };

const ZERO: Statement = {
  opening: 0n,
  paidIn: { count: 0, total: 0n },
  receivedFromPeople: 0n,
  cashedOut: 0n,
  cashOutReturned: 0n,
  cashOutReturnedLater: 0n,
  returnedLaterMonth: false,
  sent: 0n,
  withdrawn: 0n,
  networkFees: 0n,
  broughtOver: 0n,
  adjustments: null,
  closing: 0n,
};

// The property tests take about 0.3 s on a laptop and more than the default 5 s on the CI runner.
vi.setConfig({ testTimeout: 30_000 });

describe("Lagos months", () => {
  it("23:59:59.999 Lagos belongs to the month, 00:00:00.000 to the next", () => {
    const oct = lagosMonth("2026-10");
    const nov = lagosMonth("2026-11");
    expect(oct?.start.toISOString()).toBe("2026-09-30T23:00:00.000Z");
    expect(oct?.end.toISOString()).toBe("2026-10-31T23:00:00.000Z");
    expect(nov?.start).toEqual(oct?.end);
    expect(lagosMonthOf(new Date("2026-10-31T22:59:59.999Z"))).toBe("2026-10");
    expect(lagosMonthOf(new Date("2026-10-31T23:00:00.000Z"))).toBe("2026-11");
  });

  it("December is followed by January", () => {
    expect(lagosMonth("2026-12")?.end.toISOString()).toBe("2026-12-31T23:00:00.000Z");
    expect(lagosMonth("2027-01")?.start).toEqual(lagosMonth("2026-12")?.end);
    expect(statementDue(new Date("2027-01-01T07:00:00.000Z"))).toBe("2026-12");
  });

  it("refuses bad month strings", () => {
    for (const bad of ["", "2026", "2026-13", "2026-00", "2026-1", "26-10", "2026-10-01", "2026-10 ", "abcd-ef", "1999-01"]) expect(lagosMonth(bad), bad).toBeNull();
  });

  it("the month just ended is due from 08:00 Lagos on the 1st", () => {
    expect(statementDue(new Date("2026-11-01T06:59:59.999Z"))).toBeNull();
    expect(statementDue(new Date("2026-11-01T07:00:00.000Z"))).toBe("2026-10");
    // Down on the 1st: still the month just ended, and never an older one.
    expect(statementDue(new Date("2026-11-05T12:00:00.000Z"))).toBe("2026-10");
    expect(statementDue(new Date("2026-12-01T06:00:00.000Z"))).toBeNull();
  });

  it("is sent until the end of the 7th, Lagos time, and not from the 8th", () => {
    expect(statementDue(new Date("2026-11-07T22:59:59.999Z"))).toBe("2026-10");
    expect(statementDue(new Date("2026-11-07T23:00:00.000Z"))).toBeNull();
    expect(statementDue(new Date("2026-11-19T12:00:00.000Z"))).toBeNull();
    expect(statementSendEnds("2026-10")?.toISOString()).toBe("2026-11-07T23:00:00.000Z");
    expect(statementSendEnds("2026-12")?.toISOString()).toBe("2027-01-07T23:00:00.000Z");
    expect(statementSendEnds("october")).toBeNull();
  });

  it("only an ended month, from the account's first month on, has a statement", () => {
    const now = new Date("2026-12-22T10:00:00Z");
    const created = new Date("2026-10-15T10:00:00Z");
    expect(statementMonth("2026-10", created, now)).not.toBeNull();
    expect(statementMonth("2026-11", created, now)).not.toBeNull();
    for (const m of ["2026-09", "2026-12", "2027-01", "nonsense"]) expect(statementMonth(m, created, now), m).toBeNull();
    // Created at 00:30 on 1 November in Lagos: October is before the account.
    expect(statementMonth("2026-10", new Date("2026-10-31T23:30:00Z"), now)).toBeNull();
  });
});

describe("statement rows", () => {
  const of = (...m: StatementMovement[]) => statementOf(0n, m);

  it("puts each kind in its row", () => {
    const amount = usd(50_000_000n);
    const send = { transferId: "t1", userId: U, amount, buffer: usd(300_000n) };
    const adj = adjustmentEntry({ template: "credit_user", userId: U, holderKey: HOLDER, amount: usd(10_000_000n) }, "a1");
    const s = of(
      move(deposit(400_000_000n)),
      move(deposit(30_000_000n, 1), { deposit: { fromPerson: true, refundOf: null } }),
      move(payoutReserveEntry(payout)),
      move(payoutCompleteEntry({ ...payout, holderKey: HOLDER, feeUsd: usd(800_000n) })),
      move(transferReserveEntry(send)),
      move(transferSentEntry({ transferId: "t1", userId: U, holderKey: HOLDER, amount })),
      move(transferCompleteEntry({ transferId: "t1", userId: U, holderKey: HOLDER, buffer: send.buffer, actualFee: usd(250_000n) })),
      move(transferSentEntry({ transferId: "t2", userId: U, holderKey: HOLDER, amount: usd(7_000_000n) }), { transferKind: "withdraw" }),
      move(networkCostEntry({ payoutId: "po1", holderKey: HOLDER, feeUsd: usd(5_000n) })),
      move(adj),
    );
    expect(s).toEqual({
      ...ZERO,
      paidIn: { count: 1, total: 400_000_000n },
      receivedFromPeople: 30_000_000n,
      cashedOut: 100_000_000n,
      sent: 50_000_000n,
      withdrawn: 7_000_000n,
      networkFees: 250_000n,
      adjustments: 10_000_000n,
      closing: 282_750_000n,
    });
  });

  it("a returned cash-out nets to nothing", () => {
    const released = of(move(payoutReserveEntry(payout)), move(payoutReleaseEntry(payout)));
    expect(released).toEqual(ZERO);
    const refunded = of(
      move(payoutReserveEntry(payout)),
      move(payoutSentEntry({ ...payout, holderKey: HOLDER })),
      move(deposit(payout.amount), { deposit: { fromPerson: false, refundOf: { payoutId: "po1", amount: payout.amount, leftBefore: false } } }),
    );
    expect(refunded).toEqual(ZERO);
    const late = of(
      move(payoutReleaseEntry(payout)),
      move(payoutLateSentEntry({ ...payout, holderKey: HOLDER })),
      move(deposit(payout.amount), { deposit: { fromPerson: false, refundOf: { payoutId: "po1", amount: payout.amount, leftBefore: false } } }),
    );
    expect(late).toEqual(ZERO);
  });

  it("money back from a cash-out that left in an earlier month has its own row, never a negative cash-out", () => {
    const s = statementOf(0n, [move(deposit(payout.amount), { deposit: { fromPerson: false, refundOf: { payoutId: "po1", amount: payout.amount, leftBefore: true } } })]);
    expect(s).toEqual({ ...ZERO, cashOutReturned: 100_000_000n, closing: 100_000_000n });
  });

  it("money back before its cash-out is posted is from a later month, not an earlier one", () => {
    const s = of(move(deposit(payout.amount), { deposit: { fromPerson: false, refundOf: { payoutId: "po1", amount: payout.amount, leftBefore: false } } }));
    expect(s).toEqual({ ...ZERO, cashOutReturnedLater: 100_000_000n, closing: 100_000_000n });
    // "From a later month" only when every such cash-out is in the books in a later month, made before this one.
    const back = (laterMonth: boolean, id: string) => move(deposit(payout.amount), { deposit: { fromPerson: false, refundOf: { payoutId: id, amount: payout.amount, leftBefore: false, laterMonth } } });
    expect(of(back(true, "a")).returnedLaterMonth).toBe(true);
    expect(of(back(false, "a")).returnedLaterMonth).toBe(false);
    expect(of(back(true, "a"), back(false, "b")).returnedLaterMonth).toBe(false);
    expect(statementTotals(s)).toEqual({ in: 100_000_000n, out: 0n });
  });

  it("a payment under a cent is in the total and is not counted as a payment", () => {
    expect(of(move(deposit(9_999n))).paidIn).toEqual({ count: 0, total: 9_999n });
    expect(of(move(deposit(10_000n))).paidIn).toEqual({ count: 1, total: 10_000n });
    expect(of(move(deposit(9_999n)), move(deposit(400_000_000n, 1))).paidIn).toEqual({ count: 1, total: 400_009_999n });
  });

  it("a month with nothing to show: dust only, or a cash-out sent and refunded in it", () => {
    expect(hasMovement(of(move(deposit(9_999n))))).toBe(false);
    const roundTrip = of(
      move(payoutSentEntry({ ...payout, holderKey: HOLDER })),
      move(deposit(payout.amount), { deposit: { fromPerson: false, refundOf: { payoutId: "po1", amount: payout.amount, leftBefore: false } } }),
    );
    expect(hasMovement(roundTrip)).toBe(false);
    expect(hasMovement(of(move(deposit(10_000n))))).toBe(true);
    expect(hasMovement(ZERO)).toBe(false);
  });

  it("dust only sends nothing, though whole cents show one", () => {
    // Two half cents make a cent, and a dust credit can tip an opening balance over one: neither is a payment.
    const two = of(move(deposit(5_000n)), move(deposit(5_000n, 1)));
    expect(wholeCents(two).paidIn).toEqual({ count: 0, total: 10_000n });
    expect(hasMovement(two)).toBe(false);
    const tipped = statementOf(9_999n, [move(deposit(1n))]);
    expect(wholeCents(tipped).paidIn.total).toBe(10_000n);
    expect(hasMovement(tipped)).toBe(false);
    // A payment that counts, with dust beside it.
    expect(hasMovement(of(move(deposit(9_999n)), move(deposit(10_000n, 1))))).toBe(true);
  });

  it("a balance brought over is not money moving: emails never show a balance", () => {
    const brought: StatementMovement = { kind: "opening_balance", net: 40_000_000n, payoutId: null, transferKind: null, deposit: null };
    expect(hasMovement(of(brought))).toBe(false);
    expect(hasMovement(of(brought, move(deposit(5_000n))))).toBe(false);
    expect(hasMovement(of(brought, move(deposit(10_000n))))).toBe(true);
  });

  it("a refund larger than its cash-out: the rest is money paid in", () => {
    const s = of(
      move(payoutSentEntry({ ...payout, holderKey: HOLDER })),
      move(deposit(130_000_000n), { deposit: { fromPerson: false, refundOf: { payoutId: "po1", amount: payout.amount, leftBefore: false } } }),
    );
    expect(s).toEqual({ ...ZERO, paidIn: { count: 1, total: 30_000_000n }, closing: 30_000_000n });
  });

  it("an adjustment appears as its own row, never hidden in another", () => {
    const credit = adjustmentEntry({ template: "credit_user", userId: U, holderKey: HOLDER, amount: usd(10_000_000n) }, "a1");
    const debit = adjustmentEntry({ template: "debit_user", userId: U, holderKey: HOLDER, amount: usd(4_000_000n) }, "a2");
    expect(of(move(credit))).toEqual({ ...ZERO, adjustments: 10_000_000n, closing: 10_000_000n });
    expect(of(move(debit))).toEqual({ ...ZERO, adjustments: -4_000_000n, closing: -4_000_000n });
    // One undone in the same month is still shown.
    const both = of(move(credit), move({ ...credit, postings: credit.postings.map((p) => ({ ...p, amount: -p.amount })) }));
    expect(both.adjustments).toBe(0n);
    // An adjustment that does not touch the person (a fee wallet sweep) is no row of theirs.
    expect(of(move(adjustmentEntry({ template: "fee_wallet_sweep", amount: usd(1n) }, "a3"))).adjustments).toBeNull();
  });

  it("must reconcile with the ledger, and opening plus the rows must reach the closing balance", () => {
    const s = of(move(deposit(400_000_000n)));
    expect(() => assertReconciles(s, 400_000_000n)).not.toThrow();
    for (const [tampered, ledger] of [[s, 399_000_000n], [{ ...s, paidIn: { count: 1, total: 1n } }, 400_000_000n]] as const) {
      expect(() => assertReconciles(tampered, ledger)).toThrow(StatementError);
      expect(() => assertReconciles(tampered, ledger)).toThrow(/^statement: does not reconcile$/);
    }
  });

  it("an error names the kind of entry and no amount", () => {
    let thrown: unknown;
    try {
      of({ ...move(payoutReserveEntry(payout)), net: 123_456_789n });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(StatementError);
    expect((thrown as StatementError).kind).toBe("unplaced_entry");
    expect((thrown as Error).message).not.toMatch(/\d{3}/);
  });

  it("refuses an entry it cannot place rather than showing wrong numbers", () => {
    expect(() => of({ kind: "mystery" as never, net: 1n, payoutId: null, transferKind: null, deposit: null })).toThrow(/mystery/);
    expect(() => of({ ...move(payoutReserveEntry(payout)), net: 1n })).toThrow(/payout_reserve/);
    expect(() => of({ ...move(transferSentEntry({ transferId: "t", userId: U, holderKey: HOLDER, amount: usd(1n) })), transferKind: null })).toThrow(/transfer_sent/);
  });
});

/** One thing that can happen to the person's money; some need an earlier month to have started them. */
const happening = fc.record({
  what: fc.constantFrom("paid", "dust", "person", "cash_done", "cash_released", "cash_returned", "refund_first", "refund_larger", "cash_late", "send", "withdraw", "send_failed", "credit", "debit"),
  amount: fc.bigInt({ min: 1n, max: 10_000_000_000n }),
  /** A payment under a cent. */
  dust: fc.bigInt({ min: 1n, max: 9_999n }),
  fee: fc.bigInt({ min: 0n, max: 400_000n }),
  /** Which of the three months each step lands in. */
  months: fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 3, maxLength: 3 }),
});

function journalOf(list: Array<{ what: string; amount: bigint; dust: bigint; fee: bigint; months: number[] }>): StatementMovement[][] {
  const months: StatementMovement[][] = [[], [], []];
  list.forEach((h, i) => {
    const [a, b, c] = [...h.months].sort() as [number, number, number];
    const id = `x${i}`;
    const amount = usd(h.amount);
    const p = { payoutId: id, userId: U, amount };
    const t = { transferId: id, userId: U, amount, buffer: usd(300_000n) };
    const put = (month: number, d: JournalDraft, over?: Partial<StatementMovement>) => months[month]?.push(move(d, over));
    /** Money back in month `at` from the cash-out that left in month `gone`. */
    const refund = (at: number, gone: number) => ({ deposit: { fromPerson: false, refundOf: { payoutId: id, amount: h.amount, leftBefore: gone < at } } });
    if (h.what === "paid") put(a, deposit(amount, i));
    else if (h.what === "dust") put(a, deposit(usd(h.dust), i));
    else if (h.what === "person") put(a, deposit(amount, i), { deposit: { fromPerson: true, refundOf: null } });
    else if (h.what === "cash_done") {
      put(a, payoutReserveEntry(p));
      put(b, payoutCompleteEntry({ ...p, holderKey: HOLDER, feeUsd: usd(h.amount / 100n) }));
    } else if (h.what === "cash_released") {
      put(a, payoutReserveEntry(p));
      put(b, payoutReleaseEntry(p));
    } else if (h.what === "cash_returned") {
      put(a, payoutReserveEntry(p));
      put(b, payoutSentEntry({ ...p, holderKey: HOLDER }));
      put(c, deposit(amount, i), refund(c, b));
    } else if (h.what === "refund_first") {
      // The money is back before the cash-out is posted as sent.
      put(a, payoutReserveEntry(p));
      put(b, deposit(amount, i), refund(b, c));
      put(c, payoutSentEntry({ ...p, holderKey: HOLDER }));
    } else if (h.what === "refund_larger") {
      put(a, payoutReserveEntry(p));
      put(b, payoutSentEntry({ ...p, holderKey: HOLDER }));
      put(c, deposit(usd(h.amount + h.dust * 1_000n), i), refund(c, b));
    } else if (h.what === "cash_late") {
      put(a, payoutReleaseEntry(p));
      put(b, payoutLateSentEntry({ ...p, holderKey: HOLDER }));
      put(c, deposit(amount, i), refund(c, b));
    } else if (h.what === "send" || h.what === "withdraw") {
      const kind = { transferKind: h.what === "send" ? ("send" as const) : ("withdraw" as const) };
      put(a, transferReserveEntry(t), kind);
      put(b, transferSentEntry({ transferId: id, userId: U, holderKey: HOLDER, amount }), kind);
      put(c, transferCompleteEntry({ transferId: id, userId: U, holderKey: HOLDER, buffer: t.buffer, actualFee: usd(h.fee) }), kind);
    } else if (h.what === "send_failed") {
      put(a, transferReserveEntry(t));
      put(b, transferReleaseEntry(t));
    } else {
      put(a, adjustmentEntry({ template: h.what === "credit" ? "credit_user" : "debit_user", userId: U, holderKey: HOLDER, amount }, id));
    }
  });
  return months;
}

const downToCent = (v: bigint): bigint => v - (((v % 10_000n) + 10_000n) % 10_000n);

const total = (s: Statement): bigint => {
  const t = statementTotals(s);
  return s.opening + t.in - t.out;
};

describe("statement properties", () => {
  it("opening plus in minus out equals closing, and closing equals the next month's opening", () => {
    fc.assert(
      fc.property(fc.array(happening, { maxLength: 25 }), (list) => {
        let opening = 0n;
        let ledger = 0n;
        for (const movements of journalOf(list)) {
          const s = statementOf(opening, movements);
          ledger += movements.reduce((sum, m) => sum + m.net, 0n);
          // Against the postings themselves, not against the rows.
          expect(s.closing).toBe(ledger);
          expect(total(s)).toBe(s.closing);
          for (const row of [s.paidIn.total, s.receivedFromPeople, s.cashedOut, s.cashOutReturned, s.cashOutReturnedLater, s.sent, s.withdrawn, s.networkFees]) expect(row >= 0n).toBe(true);
          opening = s.closing;
        }
      }),
      { numRuns: 300 },
    );
  });

  it("in whole cents the rows still add up, each within a cent of the ledger, and nothing from nothing", () => {
    fc.assert(
      fc.property(fc.array(happening, { maxLength: 25 }), (list) => {
        let opening = 0n;
        for (const movements of journalOf(list)) {
          const s = statementOf(opening, movements);
          const c = wholeCents(s);
          expect(total(c)).toBe(c.closing);
          // Opening and closing are the balance as the app shows it, so next month's opening matches too.
          expect(c.opening).toBe(downToCent(s.opening));
          expect(c.closing).toBe(downToCent(s.closing));
          const pairs: Array<[bigint, bigint]> = [
            [s.paidIn.total, c.paidIn.total],
            [s.receivedFromPeople, c.receivedFromPeople],
            [s.cashedOut, c.cashedOut],
            [s.cashOutReturned, c.cashOutReturned],
            [s.cashOutReturnedLater, c.cashOutReturnedLater],
            [s.sent, c.sent],
            [s.withdrawn, c.withdrawn],
            [s.networkFees, c.networkFees],
            [s.broughtOver, c.broughtOver],
            [s.adjustments ?? 0n, c.adjustments ?? 0n],
          ];
          for (const [exact, shown] of pairs) {
            expect(shown % 10_000n).toBe(0n);
            expect(shown - exact < 10_000n && exact - shown < 10_000n).toBe(true);
            if (exact === 0n) expect(shown).toBe(0n);
          }
          opening = s.closing;
        }
      }),
      { numRuns: 500 },
    );
  });
});
