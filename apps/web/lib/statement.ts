/** The monthly statement's words and rows (design view `statement.month`). Amounts stay whole strings and BigInt. */
import { usdText } from "./cashout";

/** `GET /v1/statements/:month`, the part the page draws: whole cents that add up, in micro-units. */
export type StatementView = {
  month: string;
  shown: {
    opening: string;
    paidIn: { count: number; total: string };
    receivedFromPeople: string;
    cashedOut: string;
    cashOutReturned: string;
    sent: string;
    withdrawn: string;
    networkFees: string;
    broughtOver: string;
    adjustments: string | null;
    closing: string;
  };
};

export type StatementRow = { label: string; note?: string; value: string; strong?: true };

export const STATEMENT = {
  about: "Cash-out fees come out of the naira you receive, so they aren't in this list. Months run on Lagos time.",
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

export function statementPage({ month, shown: s }: StatementView): { title: string; closingLabel: string; closing: string; rows: StatementRow[] } {
  const year = Number(month.slice(0, 4));
  const n = Number(month.slice(5, 7));
  const name = MONTHS[n - 1] ?? "";
  const lastDay = `${new Date(Date.UTC(year, n, 0)).getUTCDate()} ${name}`;
  const into = (v: string) => moved(BigInt(v));
  const out = (v: string) => moved(-BigInt(v));
  const rows: StatementRow[] = [
    { label: "Opening balance", note: `1 ${name}`, value: balance(s.opening), strong: true },
    { label: "Paid to you", note: `${s.paidIn.count} ${s.paidIn.count === 1 ? "payment" : "payments"}`, value: into(s.paidIn.total) },
    { label: "From people on Settle", value: into(s.receivedFromPeople) },
    { label: "Cashed out", value: out(s.cashedOut) },
  ];
  // Rows the design does not draw appear only in a month that has them.
  if (s.cashOutReturned !== "0") rows.push({ label: "Cash-out returned", note: "From an earlier month", value: into(s.cashOutReturned) });
  rows.push({ label: "Sent to people", value: out(s.sent) });
  if (s.withdrawn !== "0") rows.push({ label: "Withdrawn", note: "To saved addresses", value: out(s.withdrawn) });
  rows.push({ label: "Network fees", value: out(s.networkFees) });
  if (s.broughtOver !== "0") rows.push({ label: "Balance brought over", note: "Made by Settle", value: into(s.broughtOver) });
  if (s.adjustments !== null) rows.push({ label: "Adjustment", note: "Made by Settle", value: into(s.adjustments) });
  rows.push({ label: "Closing balance", note: lastDay, value: balance(s.closing), strong: true });
  return { title: `${name} ${year}`, closingLabel: `Closing balance, ${lastDay}`, closing: balance(s.closing), rows };
}
