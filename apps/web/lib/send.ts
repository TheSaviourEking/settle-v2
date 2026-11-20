import { SEND } from "./copy";
import { usdText } from "./cashout";

/** The API's display status for a send. */
export type SendStatus = "on_its_way" | "arrived" | "checking" | "back_in_balance";

export interface Person {
  username: string;
  displayName: string;
  verifiedBank: true;
}
export interface RecentPerson {
  username: string;
  displayName: string;
  lastSentAt: string;
}
export interface SendQuote {
  quoteId: string;
  amount: string;
  networkCost: string;
  total: string;
  display: { amount: string; networkCost: string; total: string };
  recipient: { username: string; displayName: string };
  expiresAt: string;
}
export interface Transfer {
  id: string;
  serial: string;
  kind: "send" | "withdraw";
  status: SendStatus;
  amount: string;
  networkCost: string;
  total: string;
  display: { amount: string; networkCost: string; total: string };
  recipient: { username: string; displayName: string } | { address: string; label: string | null };
  note: string | null;
  createdAt: string;
  completedAt: string | null;
}

/** Polling stops once a send has left `on_its_way`. */
export const SEND_SETTLED: readonly SendStatus[] = ["arrived", "back_in_balance", "checking"];

/** amount + network cost, in micro-units. BigInt only. */
export const totalMicros = (amount: string, cost: string): string => (BigInt(amount) + BigInt(cost)).toString();

/** What is left of the day's limit; never below zero. */
export function remainingMicros(daily: string, used: string): string {
  const left = BigInt(daily) - BigInt(used);
  return (left < 0n ? 0n : left).toString();
}

export const firstName = (displayName: string): string => displayName.trim().split(/\s+/)[0] || "them";

/** "  @Tunde " as "tunde". */
export const normalizeUsername = (input: string): string => input.trim().replace(/^@+/, "").toLowerCase();

/** "Today", or "9 Nov", for the recent list. */
export function whenRecent(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  return d.toDateString() === now.toDateString() ? "Today" : d.toLocaleDateString([], { day: "numeric", month: "short" });
}

/** The line under the headline for a send that is checking or came back; nothing otherwise. */
export function sendStatusNote(status: SendStatus, attemptedMicros: string): string | undefined {
  if (status === "checking") return SEND.checking;
  if (status === "back_in_balance") return SEND.backInBalance(usdText(attemptedMicros));
  return undefined;
}

export interface SendActivityLine {
  who: string;
  sign: "−" | "";
  chip: string;
}

/** An activity row for a send: a deduction unless it came back. */
export function sentLine(label: string | null, status: SendStatus | string | null): SendActivityLine {
  const who = label ?? "Sent";
  switch (status) {
    case "back_in_balance":
      return { who, sign: "", chip: "Back in your balance" };
    case "arrived":
      return { who, sign: "−", chip: "Arrived" };
    case "checking":
      return { who, sign: "−", chip: "Checking" };
    default:
      return { who, sign: "−", chip: "On its way" };
  }
}

/** Send's own words for a refusal (the shared copy table speaks of cash-outs). `fallback` is the API's message. */
export function sendErrorMessage(code: string, detail: Record<string, string> | undefined, fallback: string): string {
  const left = detail?.["remainingUsd"];
  const min = detail?.["minUsd"];
  switch (code) {
    case "RECIPIENT_NOT_FOUND":
      return SEND.noSuchUser;
    case "SENDS_PAUSED":
      return "Sending is paused right now. Your dollars are safe.";
    case "CODE_INVALID":
      return "That code isn't right. Try again.";
    case "INSUFFICIENT_BALANCE":
      return "That's more than your balance, with the network cost. Nothing was sent.";
    case "LIMIT_EXCEEDED":
      return left !== undefined && /^\d{1,30}$/.test(left) ? `That's more than you can send today. You have ${usdText(left)} left.` : fallback;
    case "AMOUNT_TOO_SMALL":
      return min !== undefined && /^\d{1,30}$/.test(min) ? `The smallest send is ${usdText(min)}.` : fallback;
    case "MONEY_OUT_LOCKED":
      return fallback;
    default:
      return fallback;
  }
}
