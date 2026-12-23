/** The monthly statement's words and rows (design view `statement.month`). Amounts stay whole strings and BigInt. */
import { usdText } from "./cashout";

/** Micro-USD as strings, as the API sends money. */
type Figures = {
  opening: string;
  paidIn: { count: number; total: string };
  receivedFromPeople: string;
  cashedOut: string;
  cashOutReturned: string;
  cashOutReturnedLater: string;
  /** False: no month is named for the row above. */
  returnedLaterMonth: boolean;
  sent: string;
  withdrawn: string;
  networkFees: string;
  broughtOver: string;
  adjustments: string | null;
  closing: string;
};

/** `GET /v1/statements/:month`: the ledger's exact figures, and `shown`, whole cents that add up, which is drawn. */
export type StatementView = Figures & { month: string; shown: Figures };

export type StatementRow = { label: string; note?: string; value: string; strong?: true };

export const STATEMENT = {
  about: "Cash-out fees come out of the naira you receive, so they aren't in this list. Months run on Lagos time.",
  rounded: "Rows are rounded to the cent so they add up, so one can differ by a cent from Activity.",
  print: "Print or save as PDF",
} as const;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MINUS = "\u2212";

/** A balance, with its "$". */
const balance = (micros: string): string => usdText(micros).replace("-", MINUS);

/** A movement: "+300.00", "−0.25", or "0.00" for nothing. */
function moved(micros: bigint): string {
  const text = usdText((micros < 0n ? -micros : micros).toString()).slice(1);
  return micros === 0n ? text : `${micros < 0n ? MINUS : "+"}${text}`;
}

/** Every row that moves money, as one string each, to see whether rounding changed any. */
const movements = (f: Figures): string =>
  [f.paidIn.total, f.receivedFromPeople, f.cashedOut, f.cashOutReturned, f.cashOutReturnedLater, f.sent, f.withdrawn, f.networkFees, f.broughtOver, f.adjustments].join();

export function statementPage(view: StatementView): { title: string; closingLabel: string; closing: string; rows: StatementRow[]; about: string } {
  const { month, shown: s } = view;
  const year = Number(month.slice(0, 4));
  const n = Number(month.slice(5, 7));
  const name = MONTHS[n - 1] ?? "";
  const lastDay = `${new Date(Date.UTC(year, n, 0)).getUTCDate()} ${name}`;
  const into = (v: string) => moved(BigInt(v));
  const out = (v: string) => moved(-BigInt(v));
  const rows: StatementRow[] = [
    { label: "Opening balance", note: `1 ${name}`, value: balance(s.opening), strong: true },
    { label: "Paid to you", ...(s.paidIn.count === 0 ? {} : { note: `${s.paidIn.count} ${s.paidIn.count === 1 ? "payment" : "payments"}` }), value: into(s.paidIn.total) },
    { label: "From people on Settle", value: into(s.receivedFromPeople) },
    { label: "Cashed out", value: out(s.cashedOut) },
  ];
  // Rows the design does not draw appear only in a month that has them.
  if (s.cashOutReturned !== "0") rows.push({ label: "Cash-out returned", note: "From an earlier month", value: into(s.cashOutReturned) });
  // Back before the cash-out was in the books as sent: it leaves in a later month's "Cashed out", once it is.
  if (s.cashOutReturnedLater !== "0") rows.push({ label: "Cash-out returned", ...(s.returnedLaterMonth ? { note: "From a later month" } : {}), value: into(s.cashOutReturnedLater) });
  rows.push({ label: "Sent to people", value: out(s.sent) });
  if (s.withdrawn !== "0") rows.push({ label: "Withdrawn", note: "To saved addresses", value: out(s.withdrawn) });
  rows.push({ label: "Network fees", value: out(s.networkFees) });
  if (s.broughtOver !== "0") rows.push({ label: "Balance brought over", note: "Made by Settle", value: into(s.broughtOver) });
  if (s.adjustments !== null) rows.push({ label: "Adjustment", note: "Made by Settle", value: into(s.adjustments) });
  rows.push({ label: "Closing balance", note: lastDay, value: balance(s.closing), strong: true });
  const about = movements(view) === movements(s) ? STATEMENT.about : `${STATEMENT.about} ${STATEMENT.rounded}`;
  return { title: `${name} ${year}`, closingLabel: `Closing balance, ${lastDay}`, closing: balance(s.closing), rows, about };
}
