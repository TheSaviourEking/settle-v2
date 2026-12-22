import { ApiError } from "./api";
import { MONEY_OUT, SEND, WITHDRAW } from "./copy";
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

/** Where a send ends: polling stops. `checking` is not one of them: it can still arrive or come back. */
export const SEND_SETTLED: readonly SendStatus[] = ["arrived", "back_in_balance"];

/**
 * How a transfer's status page polls: every 2 s while on its way (for up to 5 minutes), every 15 s while it is
 * being checked (for up to 30 minutes), and not at all once it has settled. Past the give-up the page offers
 * "Check again".
 */
export type PollPlan = { everyMs: number; giveUpMs: number };
export function transferPoll(status: SendStatus): PollPlan | null {
  if (SEND_SETTLED.includes(status)) return null;
  return status === "checking" ? { everyMs: 15_000, giveUpMs: 30 * 60_000 } : { everyMs: 2_000, giveUpMs: 5 * 60_000 };
}

/** The plan after a poll: the status's own, or (`undefined`: the fetch failed) the current one, kept as it was. */
export const nextTransferPoll = (current: PollPlan | null, status: SendStatus | undefined): PollPlan | null =>
  status === undefined ? current : transferPoll(status);

/** The balance left is shown once the money has moved, come back or is held for a check. */
export const showsBalance = (status: SendStatus): boolean => status !== "on_its_way";

/** The server keeps at most 80 characters of a note (links, requests and sends). */
export const NOTE_MAX = 80;

/** amount + network cost, in micro-units. BigInt only. */
export const totalMicros = (amount: string, cost: string): string => (BigInt(amount) + BigInt(cost)).toString();

/** What is left of the day's limit; never below zero. */
export function remainingMicros(daily: string, used: string): string {
  const left = BigInt(daily) - BigInt(used);
  return (left < 0n ? 0n : left).toString();
}

/** A person as they are named in a sentence: their whole display name, the same everywhere. */
export const nameText = (displayName: string): string => displayName.trim() || "them";

/** "  @Tunde " as "tunde". */
export const normalizeUsername = (input: string): string => input.trim().replace(/^@+/, "").toLowerCase();

/** "Today", or "9 Nov", for the recent list. */
export function whenRecent(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  return d.toDateString() === now.toDateString() ? "Today" : d.toLocaleDateString([], { day: "numeric", month: "short" });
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

/**
 * Send's own words for a refusal (the shared copy table speaks of cash-outs). `fallback` is the API's message.
 * LIMIT_EXCEEDED keeps the API's words (getting paid is never paused by a limit); the page shows the D20 verify line,
 * `verifyPromptOf`, beside it.
 */
export function sendErrorMessage(code: string, detail: Record<string, string> | undefined, fallback: string): string {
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
    case "ACCOUNT_FROZEN":
      return MONEY_OUT.frozenRefusal;
    case "AMOUNT_TOO_SMALL":
      return min !== undefined && /^\d{1,30}$/.test(min) ? `The smallest send is ${usdText(min)}.` : fallback;
    case "MONEY_OUT_LOCKED":
      return fallback;
    default:
      return fallback;
  }
}

/** Codes that mean no answer from the server: no connection, an unhandled error, or a body we could not read. */
const NO_ANSWER: ReadonlySet<string> = new Set(["NETWORK", "INTERNAL", "UNKNOWN"]);

/**
 * A failed money-out step in words that say where the money is. A refusal (any answer carrying a real server code,
 * including the designed 503s such as SENDS_PAUSED, FEE_UNAVAILABLE and SCREENING_UNAVAILABLE) keeps its own words
 * (`words`, Send's by default): nothing was set aside. No answer (a network failure, an INTERNAL 500, a 5xx with no
 * code): before confirm, nothing can have moved; at confirm it may have gone through, so the person checks activity.
 */
export function moneyOutFailure(
  e: unknown,
  phase: "before" | "confirm",
  words: (code: string, detail: Record<string, string> | undefined, fallback: string) => string = sendErrorMessage,
): string {
  if (e instanceof ApiError && e.status > 0 && !NO_ANSWER.has(e.code)) return words(e.code, e.detail, e.message);
  return phase === "confirm" ? SEND.confirmUnclear : SEND.failedBeforeSend;
}

/** A send's or a withdrawal's status in words. A withdrawal is named by what the person called the address, never in crypto words. */
export interface TransferWords {
  onItsWay: string;
  arrived: string;
  checking: string;
  checkingSmall: string;
  back: string;
  /** The To row. */
  to: string;
  /** Only a send: the recipient holds a receipt with the same mark. */
  sameMark?: string;
  retry: string;
}

export function transferWords(t: Pick<Transfer, "kind" | "recipient">): TransferWords {
  if ("username" in t.recipient) {
    const { username, displayName } = t.recipient;
    const name = nameText(displayName);
    return {
      onItsWay: SEND.onItsWay(name),
      arrived: SEND.arrived(name),
      checking: `Your send to ${name} is being checked.`,
      checkingSmall: SEND.checkingSmall,
      back: SEND.backNothingLost(name),
      to: `@${username}`,
      sameMark: SEND.sameMark(name),
      retry: `/send?to=${encodeURIComponent(username)}`,
    };
  }
  const last4 = t.recipient.address.slice(-4);
  const name = t.recipient.label ?? `your saved address ···${last4}`;
  return {
    onItsWay: WITHDRAW.onItsWay(name),
    arrived: WITHDRAW.arrived(name),
    checking: WITHDRAW.checking(name),
    checkingSmall: WITHDRAW.checkingSmall,
    back: WITHDRAW.backNothingLost(name),
    to: `${t.recipient.label ?? "Saved address"} ···${last4}`,
    retry: "/settings/crypto",
  };
}
