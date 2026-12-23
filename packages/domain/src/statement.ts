/**
 * A month's statement: which row each ledger entry belongs to, on Lagos time. Pure: the entries are read from the
 * ledger (user_available plus user_reserved) by the caller, never from the balance mirror.
 */
import type { JournalKind } from "@settle/contracts";
import { lagosDayStart } from "./limits.js";

const HOUR_MS = 3_600_000;
/** Statements are sent from this hour, Lagos time, on the 1st, */
export const STATEMENT_SEND_HOUR = 8;
/** to the end of this day of the month, Lagos time. After it, that month's email is not sent at all. */
export const STATEMENT_SEND_LAST_DAY = 7;

/**
 * One cent. A credit below it (dust) is still posted, since the ledger must equal the chain, but it
 * is not a payment to tell anyone about: no intent match, no receipt, no notification, no activity.
 */
export const RECEIPT_MIN_MICROS = 10_000n;

/** A statement that cannot be built. The message and `kind` say what was wrong and never an amount. */
export class StatementError extends Error {
  constructor(
    readonly kind: "unknown_entry" | "unplaced_entry" | "does_not_reconcile",
    message: string,
  ) {
    super(message);
    this.name = "StatementError";
  }
}

export type MonthRange = { month: string; start: Date; end: Date };

const MONTH = /^(20\d{2})-(0[1-9]|1[0-2])$/;

/** Midnight in Lagos on the 1st of month `m` (0-based; 12 is the next January) of year `y`. */
const monthStart = (y: number, m: number): Date => lagosDayStart(new Date(Date.UTC(y, m, 1, 12)));

/** "2026-10" as the half-open instants of that month in Lagos, or null when it is not a month. */
export function lagosMonth(month: string): MonthRange | null {
  const parts = MONTH.exec(month);
  if (!parts) return null;
  const y = Number(parts[1]);
  const m = Number(parts[2]) - 1;
  return { month, start: monthStart(y, m), end: monthStart(y, m + 1) };
}

/** The Lagos month `at` falls in, "YYYY-MM". */
export const lagosMonthOf = (at: Date): string => new Date(at.getTime() + HOUR_MS).toISOString().slice(0, 7);

/** The month's range, when it has ended and the account existed in it; else null. */
export function statementMonth(month: string, accountCreatedAt: Date, now: Date): MonthRange | null {
  const range = lagosMonth(month);
  if (!range || range.end.getTime() > now.getTime() || range.end.getTime() <= accountCreatedAt.getTime()) return null;
  return range;
}

/** The instant `month`'s email can no longer be sent: the end of the 7th, Lagos time, after it. */
export function statementSendEnds(month: string): Date | null {
  const range = lagosMonth(month);
  return range && new Date(range.end.getTime() + STATEMENT_SEND_LAST_DAY * 24 * HOUR_MS);
}

/**
 * The month whose statements are to be sent now: the one just ended, from 08:00 Lagos on the 1st to the end of the 7th.
 * Null at any other time.
 */
export function statementDue(now: Date): string | null {
  const current = lagosMonth(lagosMonthOf(now));
  if (!current || now.getTime() < current.start.getTime() + STATEMENT_SEND_HOUR * HOUR_MS) return null;
  const ended = lagosMonthOf(new Date(current.start.getTime() - 1));
  return now.getTime() < (statementSendEnds(ended)?.getTime() ?? 0) ? ended : null;
}

/** One journal entry as it touched one person. */
export type StatementMovement = {
  kind: JournalKind;
  /** What it did to the person's money, available plus reserved: positive in, negative out. */
  net: bigint;
  /** The payout of a payout entry. */
  payoutId: string | null;
  /** The transfer of a transfer entry. */
  transferKind: "send" | "withdraw" | null;
  /**
   * For a deposit: whether another person on Settle sent it, and the cash-out it is the money back of (with that
   * cash-out's amount), if it is one. `leftBefore`: that cash-out's money left before this month began.
   */
  deposit: { fromPerson: boolean; refundOf: {
      payoutId: string;
      amount: bigint;
      leftBefore: boolean;
      /** The cash-out is in the books as sent in a month after this one, and was made before this one. */
      laterMonth?: boolean;
    } | null } | null;
};

/** Micro-USD. Every row but `adjustments` and `broughtOver` is a magnitude; those two are signed. */
export type Statement = {
  opening: bigint;
  paidIn: { count: number; total: bigint };
  receivedFromPeople: bigint;
  cashedOut: bigint;
  /** Money back from a cash-out that left the account in an earlier month. */
  cashOutReturned: bigint;
  /** Money back before its cash-out is in the books as sent: the month it leaves is a later one. */
  cashOutReturnedLater: bigint;
  /** Whether all of `cashOutReturnedLater` may be said to be "from a later month": see `refundOf.laterMonth`. */
  returnedLaterMonth: boolean;
  sent: bigint;
  withdrawn: bigint;
  networkFees: bigint;
  /** An `opening_balance` entry: a balance Settle carried over. */
  broughtOver: bigint;
  /** Null when Settle made none that month; zero when those it made cancel out. */
  adjustments: bigint | null;
  closing: bigint;
};

const CASH_OUT_LEFT: ReadonlySet<JournalKind> = new Set(["payout_sent", "payout_late_sent", "payout_complete"]);

/**
 * The statement of one month's entries after `opening`. Throws on an entry it cannot place: a wrong statement is worse
 * than none.
 */
export function statementOf(opening: bigint, movements: readonly StatementMovement[]): Statement {
  const s: Statement = {
    opening,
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
    closing: opening,
  };
  // The cash-outs whose money left this month: money back from one of these nets off "Cashed out".
  const left = new Set(movements.filter((m) => CASH_OUT_LEFT.has(m.kind)).map((m) => m.payoutId));
  // Dust is money in, but not a payment to count.
  const paid = (amount: bigint): void => {
    s.paidIn = { count: s.paidIn.count + (amount >= RECEIPT_MIN_MICROS ? 1 : 0), total: s.paidIn.total + amount };
  };
  for (const m of movements) {
    s.closing += m.net;
    const unplaced = (): never => {
      throw new StatementError("unplaced_entry", `statement: cannot place a ${m.kind} entry`);
    };
    switch (m.kind) {
      case "deposit": {
        if (!m.deposit || m.net < 0n) unplaced();
        const refund = m.deposit?.refundOf;
        if (refund) {
          const back = m.net < refund.amount ? m.net : refund.amount;
          if (left.has(refund.payoutId)) s.cashedOut -= back;
          else if (refund.leftBefore) s.cashOutReturned += back;
          else {
            s.returnedLaterMonth = (s.cashOutReturnedLater === 0n || s.returnedLaterMonth) && refund.laterMonth === true;
            s.cashOutReturnedLater += back;
          }
          if (m.net > back) paid(m.net - back);
        } else if (m.deposit?.fromPerson) s.receivedFromPeople += m.net;
        else paid(m.net);
        break;
      }
      case "payout_sent":
      case "payout_late_sent":
      case "payout_complete":
        s.cashedOut -= m.net;
        break;
      case "transfer_sent":
        if (m.transferKind === "send") s.sent -= m.net;
        else if (m.transferKind === "withdraw") s.withdrawn -= m.net;
        else unplaced();
        break;
      // What the network charged out of the reserve; the unused part only moves back to available.
      case "transfer_complete":
        s.networkFees -= m.net;
        break;
      case "adjustment":
        // One that moves only Settle's own accounts is nobody's row.
        if (m.net !== 0n) s.adjustments = (s.adjustments ?? 0n) + m.net;
        break;
      case "opening_balance":
        s.broughtOver += m.net;
        break;
      // Moves between available and reserved, or between Settle's own accounts: the person's money does not change.
      case "payout_reserve":
      case "payout_release":
      case "transfer_reserve":
      case "transfer_release":
      case "network_cost":
        if (m.net !== 0n) unplaced();
        break;
      default: {
        const unknown: never = m.kind;
        throw new StatementError("unknown_entry", `statement: unknown entry kind ${String(unknown)}`);
      }
    }
  }
  return s;
}

/** Each movement row, signed as it moves the balance. */
const signedRows = (s: Statement): bigint[] => [
  s.paidIn.total,
  s.receivedFromPeople,
  -s.cashedOut,
  s.cashOutReturned,
  s.cashOutReturnedLater,
  -s.sent,
  -s.withdrawn,
  -s.networkFees,
  s.broughtOver,
  s.adjustments ?? 0n,
];

/** Everything that came in and everything that went out, as two magnitudes. */
export function statementTotals(s: Statement): { in: bigint; out: bigint } {
  const rows = signedRows(s);
  return { in: rows.reduce((t, v) => (v > 0n ? t + v : t), 0n), out: rows.reduce((t, v) => (v < 0n ? t - v : t), 0n) };
}

/**
 * Two checks before anything is shown: the walk over the entries ends where the ledger does, and so does opening plus
 * the rows' money in minus money out.
 */
export function assertReconciles(s: Statement, ledgerClosing: bigint): void {
  const totals = statementTotals(s);
  if (s.closing !== ledgerClosing || s.opening + totals.in - totals.out !== ledgerClosing) {
    throw new StatementError("does_not_reconcile", "statement: does not reconcile");
  }
}

const CENT = 10_000n;
const remainder = (v: bigint): bigint => ((v % CENT) + CENT) % CENT;
const floorCent = (v: bigint): bigint => v - remainder(v);

/**
 * The statement in whole cents, for showing. The ledger holds millionths (a network fee is often a fraction of a
 * cent), so rows cut off one by one would not add up. Opening and closing are cut down to the cent, as the balance is
 * shown; the cents that leaves over go to the rows with the largest fractions. So opening plus in minus out equals
 * closing to the cent, every row is within a cent of the ledger, and a row of nothing stays nothing.
 */
export function wholeCents(s: Statement): Statement {
  const exact = signedRows(s);
  const shown = exact.map(floorCent);
  const opening = floorCent(s.opening);
  const closing = floorCent(s.closing);
  let spare = closing - opening - shown.reduce((t, v) => t + v, 0n);
  const byFraction = exact.map((v, i) => ({ i, fraction: remainder(v) })).sort((a, b) => Number(b.fraction - a.fraction));
  for (const { i, fraction } of byFraction) {
    if (spare <= 0n || fraction === 0n) break;
    shown[i] = (shown[i] ?? 0n) + CENT;
    spare -= CENT;
  }
  const [paidIn = 0n, people = 0n, cashedOut = 0n, returned = 0n, returnedLater = 0n, sent = 0n, withdrawn = 0n, fees = 0n, brought = 0n, adjustments = 0n] = shown;
  return {
    opening,
    paidIn: { count: s.paidIn.count, total: paidIn },
    receivedFromPeople: people,
    cashedOut: -cashedOut,
    cashOutReturned: returned,
    cashOutReturnedLater: returnedLater,
    returnedLaterMonth: s.returnedLaterMonth,
    sent: -sent,
    withdrawn: -withdrawn,
    networkFees: -fees,
    broughtOver: brought,
    adjustments: s.adjustments === null ? null : adjustments,
    closing,
  };
}

/**
 * Whether the month gets an email. A row must show more than nothing in whole cents, and behind it there must be a
 * counted payment or another row of at least a cent: rounding can show a cent for dust alone. A balance brought over
 * is neither, since the email leaves it out.
 */
export function hasMovement(s: Statement): boolean {
  if (signedRows({ ...wholeCents(s), broughtOver: 0n }).every((v) => v === 0n)) return false;
  const beyondPayments = signedRows({ ...s, paidIn: { count: 0, total: 0n }, broughtOver: 0n });
  return s.paidIn.count > 0 || beyondPayments.some((v) => v >= CENT || v <= -CENT);
}
