import { SERIAL } from "./pay";

/** `GET /v1/pricing`: the fees and limits in effect. Money is micro-USD strings. */
export interface Pricing {
  feeBps: number;
  minUsd: string | null;
  quoteTtlSeconds: number;
  tiers: Array<{ tier: number; dailyUsd: string; open: boolean }>;
  tier2RequiresBvn: boolean;
}

/** 80 basis points as "0.8". */
export const percentText = (bps: number): string => (bps / 100).toString();

/** The fee on an amount, in micro-USD, rounded to the cent as the page shows it. */
export function feeMicros(amountMicros: string, bps: number): string {
  const cents = (BigInt(amountMicros) * BigInt(bps) + 50_000_000n) / 100_000_000n;
  return (cents * 10_000n).toString();
}

/** The naira rate in the worked example (1,416.74 to the dollar), in kobo. An example only: the app shows the real one. */
const EXAMPLE_KOBO_PER_USD = 141_674n;

/** What $100 pays out in the worked example, in kobo, after the fee. */
export function exampleNairaKobo(bps: number): string {
  const gross = EXAMPLE_KOBO_PER_USD * 100n;
  return (gross - (gross * BigInt(bps) + 5_000n) / 10_000n).toString();
}

/** "5 minutes", "90 seconds": how long a quote holds. */
export function holdText(seconds: number): string {
  if (seconds % 60 !== 0) return `${seconds} seconds`;
  const m = seconds / 60;
  return m === 1 ? "1 minute" : `${m} minutes`;
}

/** The first tier whose daily limit fits the amount, or undefined when none does. */
export const tierFor = (amountMicros: string, tiers: Pricing["tiers"]): Pricing["tiers"][number] | undefined =>
  tiers.find((t) => BigInt(amountMicros) <= BigInt(t.dailyUsd));

/** A receipt number as people type it ("stl 4q7k 2291") in its own form, or undefined when it can't be one. */
export function readSerial(typed: string): string | undefined {
  const bare = typed.toUpperCase().replace(/[^0-9A-Z]/g, "");
  const s = `${bare.slice(0, 3)}-${bare.slice(3, 7)}-${bare.slice(7)}`;
  return SERIAL.test(s) ? s : undefined;
}

const WANTED = "settle.wanted";

/** The name picked on the landing page, kept for this tab until sign-up reaches its username step. */
export function keepWanted(username: string): void {
  try {
    sessionStorage.setItem(WANTED, username);
  } catch {
    /* storage unavailable: they type it again */
  }
}

export function readWanted(): string {
  try {
    return sessionStorage.getItem(WANTED) ?? "";
  } catch {
    return "";
  }
}
