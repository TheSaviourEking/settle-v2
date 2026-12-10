import { amountText } from "@settle/ui";
import { MONEY_OUT } from "./copy";
import { toUsd } from "./money";

/** What the person is told about a cash-out; the API's display status. */
export type PayoutStatus = "on_its_way" | "delayed" | "arrived" | "coming_back" | "back_in_balance" | "checking";

export interface CashoutOptions {
  bankAccounts: Array<{ id: string; bankName: string; last4: string; accountName: string }>;
  tier: number;
  dailyUsd: string;
  usedTodayUsd: string;
  remainingUsd: string;
  minUsd: string;
  feeBps: number;
  paused: boolean;
  /** Null while locked means a lock with no valid end: still locked. */
  moneyOutLockedUntil: string | null;
  /** Nothing can leave until the account is unfrozen; getting paid still works. A freeze wins over a lock. */
  frozen: boolean;
  locked: boolean;
}

export interface CashoutQuote {
  id: string;
  amountUsd: string;
  feeUsd: string;
  feeBps: number;
  effectiveRate: string;
  ngnGross: string;
  feeNgn: string;
  ngnNet: string;
  expiresAt: string;
  bank: { name: string; last4: string };
}

export interface Payout {
  id: string;
  serial: string;
  state: PayoutStatus;
  amountUsd: string;
  feeUsd: string;
  effectiveRate: string;
  ngnNet: string;
  ngnOut: string | null;
  /** "GTBank ···6789", never the account number. */
  bank: string;
  createdAt: string;
  completedAt: string | null;
  seconds: number;
}

/** Whole-dollar amounts as the API's micro-units, shown as "$1,648.50". */
export const usdText = (micros: string): string => amountText(toUsd(micros));

const group = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Kobo (a bigint string) as "₦70,270.30". BigInt and strings only. */
export function ngnText(kobo: string): string {
  const k = BigInt(kobo);
  const abs = k < 0n ? -k : k;
  const text = `₦${group((abs / 100n).toString())}.${(abs % 100n).toString().padStart(2, "0")}`;
  return k < 0n ? `-${text}` : text;
}

/** A decimal rate string with its whole part grouped: "1416.74" becomes "1,416.74". */
export function rateText(rate: string): string {
  const [whole = "0", frac] = rate.split(".");
  return frac === undefined ? group(whole) : `${group(whole)}.${frac}`;
}

/** "Fee, 0.8%" from basis points. */
export const feeLabel = (bps: number): string => `Fee, ${bps / 100}%`;

/** The review's countdown, "0:42", from `expiresAt`. Never below 0:00. */
export function holdClock(expiresAt: string, now: number): string {
  const s = Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export const holdExpired = (expiresAt: string, now: number): boolean => new Date(expiresAt).getTime() <= now;

/** When a money-out lock ends: "14:32 today", "14:32 tomorrow", or "14:32 on 21 Nov". */
export function unlockTime(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const t = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(at) - day(now)) / 86_400_000);
  if (diff <= 0) return `${t} today`;
  if (diff === 1) return `${t} tomorrow`;
  return `${t} on ${at.toLocaleDateString([], { day: "numeric", month: "short" })}`;
}

/** "Arrived in GTBank ···6789, in 38 seconds": seconds as the API counted them. */
export const arrivedLine = (bank: string, seconds: number): string => `Arrived in ${bank}, in ${seconds} ${seconds === 1 ? "second" : "seconds"}`;

/** The line under the headline for a cash-out that is not simply on its way or arrived. */
export function statusNote(status: PayoutStatus, amountMicros: string, bank: string): string | undefined {
  const amount = usdText(amountMicros);
  switch (status) {
    case "delayed":
      return `Waiting for the bank to confirm. If it can't go through, the ${amount} comes straight back to your balance.`;
    case "coming_back":
      return "Your money is with our payout partner and coming back.";
    case "back_in_balance":
      return `Your cash out to ${bank} didn't go through. ${amount} is back in your balance.`;
    case "checking":
      return "We're checking this cash out. Your money is safe.";
    default:
      return undefined;
  }
}

/** Polling stops once the payout has settled one way or the other. */
export const SETTLED: readonly PayoutStatus[] = ["arrived", "back_in_balance", "checking"];

export interface ActivityLine {
  who: string;
  /** "+" for money in, the minus sign for money out, "" for a cash-out that never left the balance. */
  sign: "+" | "−" | "";
  chip: string;
}

/** What an activity row says. Only a cash-out that failed or is back in the balance is not a deduction; one coming back still is. */
export function cashoutLine(label: string | null, status: PayoutStatus | null): ActivityLine {
  const who = label ?? "Cash out";
  switch (status) {
    case "back_in_balance":
      return { who, sign: "", chip: "Back in your balance" };
    case "coming_back":
      return { who, sign: "\u2212", chip: "Coming back" };
    case "arrived":
      return { who, sign: "−", chip: "Arrived" };
    case "delayed":
      return { who, sign: "−", chip: "Delayed" };
    case "checking":
      return { who, sign: "−", chip: "Checking" };
    default:
      return { who, sign: "−", chip: "On its way" };
  }
}

export interface MoneyOutBanner {
  kind: "frozen" | "held" | "paused";
  title: string;
  body: string;
  /** The line under Home's buttons. */
  note: string;
  /** Whether Cash out and Send can be opened. */
  cashOut: boolean;
  send: boolean;
}

/**
 * The one banner Home, Cash out and Send show about money leaving, or null. A freeze wins over a lock, and a lock
 * over a pause (an admin switch). `frozen` and `locked` decide, never `moneyOutLockedUntil` alone: it is null for a
 * lock with no valid end, which still holds the money, and only names the time when it has one.
 */
export function moneyOutBanner(
  state: Pick<CashoutOptions, "frozen" | "locked" | "moneyOutLockedUntil">,
  paused: { sends: boolean; payouts: boolean } | undefined,
  now: Date = new Date(),
): MoneyOutBanner | null {
  if (state.frozen) {
    return { kind: "frozen", title: MONEY_OUT.frozenTitle, body: MONEY_OUT.frozenBody, note: MONEY_OUT.frozenNote, cashOut: false, send: false };
  }
  if (state.locked) {
    if (state.moneyOutLockedUntil === null) {
      return { kind: "held", title: MONEY_OUT.heldNoTimeTitle, body: MONEY_OUT.heldNoTimeBody, note: MONEY_OUT.heldNoTimeNote, cashOut: false, send: false };
    }
    const at = unlockTime(state.moneyOutLockedUntil, now);
    return { kind: "held", title: MONEY_OUT.heldTitle, body: MONEY_OUT.heldBody(at), note: MONEY_OUT.heldNote(at), cashOut: false, send: false };
  }
  if (paused && (paused.sends || paused.payouts)) {
    const title = paused.sends && paused.payouts ? MONEY_OUT.pausedBoth : paused.sends ? MONEY_OUT.pausedSends : MONEY_OUT.pausedPayouts;
    return { kind: "paused", title, body: MONEY_OUT.pausedBody, note: title, cashOut: !paused.payouts, send: !paused.sends };
  }
  return null;
}
