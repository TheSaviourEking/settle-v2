import { formatNgn, formatUsd, TERMINAL_PAYOUT_STATES, type NotifyTemplate, type PayoutState } from "@settle/contracts";
import { mulUsdRate } from "@settle/domain";
import type { PayoutRecord, UnitOfWork } from "@settle/ports";
import type { ReturnedVia } from "./applyTransition.js";

export type CashoutKind = "done" | "slow" | "returned";
export const CASHOUT_KINDS: readonly CashoutKind[] = ["done", "slow", "returned"];

export type CashoutNotice =
  | { send: true; to: string; template: Extract<NotifyTemplate, `cashout_${string}`>; data: Record<string, string> }
  /** Nothing to send: the payout is unknown, the person has no email (cash-out mail is email only), or it moved on. */
  | { send: false; reason: "no_payout" | "no_email" | "moved_on" };

/**
 * Where each notice still tells the truth. A release notice holds only while the payout is still `failed`
 * (on the late path it has since gone `returning`: the refund notice that follows says it instead).
 */
export function stillTrue(kind: CashoutKind, via: ReturnedVia | undefined, s: PayoutState): boolean {
  if (kind === "done") return s === "completed";
  if (kind === "slow") return !TERMINAL_PAYOUT_STATES.includes(s) && s !== "returning";
  if (via === "release") return s === "failed";
  if (via === "refund") return s === "returned";
  return s === "failed" || s === "returned";
}

/** Symbols are part of the copy: amounts go in bare. */
const bare = (formatted: string): string => formatted.replace(/^[$₦]/, "");

/** "1416.74" as "1,416.74". */
function groupRate(rate: string): string {
  const [whole = "0", frac] = rate.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac === undefined ? grouped : `${grouped}.${frac}`;
}

/** 80 bps as "0.8", 125 as "1.25", 100 as "1". */
function percentOfBps(bps: number): string {
  const whole = Math.floor(bps / 100);
  const rest = bps % 100;
  return rest === 0 ? String(whole) : `${whole}.${String(rest).padStart(2, "0").replace(/0$/, "")}`;
}

/** "GTBank ···6789" into its bank name and last four digits. */
function bankParts(label: string): { bank: string; last4: string } {
  const at = label.lastIndexOf(" ···");
  return at < 0 ? { bank: label, last4: "" } : { bank: label.slice(0, at), last4: label.slice(at + 4) };
}

export function dataFor(kind: CashoutKind, p: PayoutRecord, webOrigin: string): Record<string, string> {
  const { bank, last4 } = bankParts(p.bankLabel);
  const startedAt = p.createdAt.toISOString();
  if (kind === "slow") return { ngnNet: bare(formatNgn(p.ngnNetKobo)), bank, last4, startedAt };
  // A returned payout changes no more, so its last change is when the money came back.
  if (kind === "returned") return { amount: bare(formatUsd(p.amountUsd)), bank, last4, startedAt, returnedAt: p.updatedAt.toISOString(), retryUrl: `${webOrigin}/cash-out` };
  const end = p.completedAt ?? p.updatedAt;
  const got = bare(formatNgn(p.ngnOutKobo ?? p.ngnNetKobo));
  return {
    ngnOut: got,
    bank,
    last4,
    seconds: String(Math.max(0, Math.floor((end.getTime() - p.createdAt.getTime()) / 1000))),
    amount: bare(formatUsd(p.amountUsd)),
    rate: groupRate(p.effectiveRate),
    feePercent: percentOfBps(p.feeBps),
    fee: bare(formatNgn(mulUsdRate(p.feeUsd, p.effectiveRate))),
    got,
    serial: p.serial,
    arrivedAt: end.toISOString(),
  };
}

/**
 * The email for one cash-out moment, read fresh at send time. A notice that is no longer true (a "done"
 * for a payout reversed since, a "slow" for one that has landed) is not sent.
 */
export async function cashoutNotice(
  deps: { uow: UnitOfWork; webOrigin: string },
  payoutId: string,
  kind: CashoutKind,
  via?: ReturnedVia,
): Promise<CashoutNotice> {
  const found = await deps.uow.run(async (r) => {
    const p = await r.payouts.get(payoutId);
    return p ? { p, contact: await r.accounts.contactOf(p.userId) } : null;
  });
  if (!found) return { send: false, reason: "no_payout" };
  const { p, contact } = found;
  if (!stillTrue(kind, via, p.state)) return { send: false, reason: "moved_on" };
  if (!contact || contact.kind !== "email") return { send: false, reason: "no_email" };
  return { send: true, to: contact.value, template: `cashout_${kind}`, data: dataFor(kind, p, deps.webOrigin) };
}
