import { sendErrorMessage } from "./send";

/** Crypto withdrawal shapes, as the API sends them. Only the owner's list and add responses carry a full address. */
export interface SavedAddress {
  id: string;
  label: string | null;
  address: string;
  usableFrom: string;
  coolingOff: boolean;
}

export interface WithdrawQuote {
  quoteId: string;
  amount: string;
  networkCost: string;
  total: string;
  display: { amount: string; networkCost: string; total: string };
  /** Already shortened by the API. */
  address: { id: string; label: string | null; address: string };
  expiresAt: string;
}

/** "0x1234…5678" from a full address. An already shortened one is returned as it is. */
export const maskAddress = (address: string): string => (address.includes("…") || address.length <= 10 ? address : `${address.slice(0, 4)}…${address.slice(-4)}`);

/** "17 Nov, 12:04" in the person's own time. */
export function dayTime(iso: string): string {
  const d = new Date(iso);
  const date = d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
  return `${date}, ${time}`;
}

/** "Ready", or "Ready from 17 Nov, 12:04" while the address is cooling off. */
export const readyLabel = (a: Pick<SavedAddress, "coolingOff" | "usableFrom">): string => (a.coolingOff ? `Ready from ${dayTime(a.usableFrom)}` : "Ready");

/** The line after an address is added. */
export const addedLine = (usableFromIso: string): string => `Added. It can receive money from ${dayTime(usableFromIso)}.`;

export interface Refusal {
  title: string;
  body: string;
}

/**
 * The designed refusals for an address that cannot be used. `add` is when it is checked for saving (nothing was
 * saved); `confirm` is when it is checked again before a send (nothing was sent, the dollars are still there).
 * Undefined for any other code.
 */
export function cryptoRefusal(code: string, phase: "add" | "confirm"): Refusal | undefined {
  const after = phase === "add" ? "Nothing was saved." : "Nothing was sent, and your dollars are still in your balance.";
  switch (code) {
    case "ADDRESS_BLOCKED":
      return { title: "We can't send to this address.", body: after };
    case "SCREENING_UNAVAILABLE":
      return {
        title: "We couldn't check this address right now.",
        body: phase === "add" ? "Nothing was sent. Try again later. Nothing was saved." : "Nothing was sent. Try again later. Your dollars are still in your balance.",
      };
    case "ADDRESS_IS_SETTLE_USER":
      return {
        title: "That address belongs to someone on Settle.",
        body: phase === "add" ? "Send to their username instead. Nothing was saved." : "Send to their username instead. Nothing was sent, and your dollars are still in your balance.",
      };
    default:
      return undefined;
  }
}

/** A refusal that is not one of the designed address refusals, in words: cooling-off with its time, then Send's words. */
export function cryptoErrorMessage(code: string, detail: Record<string, string> | undefined, fallback: string): string {
  if (code === "ADDRESS_COOLING_OFF" && detail?.["usableFrom"]) return `A new address can receive money from ${dayTime(detail["usableFrom"])}. Your balance is unchanged.`;
  return sendErrorMessage(code, detail, fallback);
}
