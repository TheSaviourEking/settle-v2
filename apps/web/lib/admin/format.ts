import { amountParts, amountText } from "@settle/ui";
import type { ConfigEditable } from "@settle/contracts";
import { dollarsToMicros, toUsd } from "../money";

/**
 * The console's formats. Money goes through `lib/money.ts` and `@settle/ui`'s formatter, never a second one: this file
 * only adds the console's minus sign (U+2212, as the drawing writes it), WAT times and config units.
 */

const MINUS = "−";

/** Micro-USD as the console writes it: "$1,648.50", "−$12.40". */
export function usd(micros: string): string {
  const t = amountText(toUsd(micros));
  return t.startsWith("-") ? `${MINUS}${t.slice(1)}` : t;
}

/** A movement's effect: "+$50.00" or "−$50.00". */
export function signedUsd(micros: string): string {
  const t = usd(micros);
  return t.startsWith(MINUS) ? t : `+${t}`;
}

/** The parts the large figures (`bigAmt`) draw: the currency and the cents small and light. */
export function usdParts(micros: string): { neg: boolean; int: string; dec: string } {
  const p = amountParts(toUsd(micros));
  return { neg: p.sign === "-", int: p.int, dec: p.dec };
}

// ---- times: WAT, Lagos (UTC+1 all year) ----------------------------------------------------------

const TZ = "Africa/Lagos";
const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, ...o });
const HM = fmt({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const DM = fmt({ day: "numeric", month: "short" });
const DMY = fmt({ day: "numeric", month: "short", year: "numeric" });
const WD = fmt({ weekday: "short" });

/** "14:32". */
export const watTime = (iso: string | Date): string => HM.format(new Date(iso));
/** "16 Nov, 14:32". */
export const watDateTime = (iso: string | Date): string => `${DM.format(new Date(iso))}, ${watTime(iso)}`;
/** "12 Mar 2025". */
export const watDate = (iso: string | Date): string => DMY.format(new Date(iso));
/** The page header's "Mon 16 Nov, 14:32 WAT". */
export const nowLabel = (now: Date): string => `${WD.format(now)} ${watDateTime(now)} WAT`;

/** How long since `iso`: "under a minute", "40 min", "2 h 02 min", "1 d 2 h". */
export function age(iso: string, now: Date = new Date()): string {
  const min = Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (min < 1) return "under a minute";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ${String(min % 60).padStart(2, "0")} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

// ---- config values -------------------------------------------------------------------------------

/** A config value as the settings pages show it: basis points as a percent, dollars as money, seconds as "300 s". */
export function configText(unit: ConfigEditable["unit"], value: string): string {
  if (unit === "bps") {
    const bps = BigInt(value);
    return `${bps / 100n}.${String(bps % 100n).padStart(2, "0")}%`;
  }
  if (unit === "usd") {
    const m = dollarsToMicros(value);
    return m === undefined ? value : usd(m);
  }
  return `${BigInt(value).toLocaleString("en-US")} s`;
}
