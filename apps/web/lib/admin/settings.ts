import type { ConfigEditable, ConfigHistoryRow, FeatureFlags } from "@settle/contracts";
import { centsToMicros } from "../money";
import { configText } from "./format";

/**
 * Fees and limits (`vFees` in the drawing): the form's units, the WAT schedule and the impact line. The impact line is
 * worked out from the config alone; the drawing's revenue estimates are not shown (there is no volume read model).
 */

export type SettingGroup = "Fees and quotes" | "Limits by tier" | "Reconciliation settings";

/** The table's group for a row, in the drawing's order. */
export function groupOf(e: Pick<ConfigEditable, "path">): SettingGroup {
  const key = e.path[0] ?? "";
  if (key === "tiers") return "Limits by tier";
  if (key.startsWith("recon") || key.startsWith("adjustment")) return "Reconciliation settings";
  return "Fees and quotes";
}

/** A stored value as the form shows it: basis points as a percent ("0.80"), dollars and seconds as they are. */
export function inputText(unit: ConfigEditable["unit"], value: string): string {
  if (unit !== "bps" || !/^\d+$/.test(value)) return value;
  const bps = BigInt(value);
  return `${bps / 100n}.${String(bps % 100n).padStart(2, "0")}`;
}

/** The bounds as the console writes them. */
const bound = (e: ConfigEditable, n: number): string => configText(e.unit, e.unit === "bps" ? String(n) : e.unit === "usd" ? n.toFixed(2) : String(n));

export type Parsed = { ok: true; value: number | string } | { ok: false; error: string };

/**
 * What was typed, as the value to store: a percent to basis points, dollars to a "1500.50" string, whole seconds.
 * Null when nothing is typed yet.
 */
export function parseSetting(e: ConfigEditable, typed: string): Parsed | null {
  const t = typed.trim().replace(/%$/, "").trim();
  if (!t) return null;
  const outside: Parsed = { ok: false, error: `${e.label} must be between ${bound(e, e.min)} and ${bound(e, e.max)}.` };
  if (e.unit === "usd") {
    const micros = centsToMicros(t);
    if (micros === undefined) return /^\$?[\d,]*\.\d{3,}$/.test(t) ? { ok: false, error: "Use at most two decimals." } : { ok: false, error: "Enter a number." };
    const m = BigInt(micros);
    if (m < BigInt(Math.round(e.min * 1e6)) || m > BigInt(Math.round(e.max * 1e6))) return outside;
    const cents = m / 10_000n;
    return { ok: true, value: `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}` };
  }
  if (!/^\d+(\.\d+)?$/.test(t)) return { ok: false, error: "Enter a number." };
  let n: number;
  if (e.unit === "bps") {
    const [whole = "0", frac = ""] = t.split(".");
    if (frac.length > 2) return { ok: false, error: "Use at most two decimals." };
    n = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  } else {
    if (t.includes(".")) return { ok: false, error: "Use whole seconds." };
    n = Number(t);
  }
  if (n < e.min || n > e.max) return outside;
  return { ok: true, value: n };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A copy of `value` with `path` set to `v`: a console change sends the kind's whole value back. */
export function withValue<T>(value: T, path: readonly string[], v: unknown): T {
  const [head, ...rest] = path;
  if (head === undefined) return v as T;
  const obj: Record<string, unknown> = isRecord(value) ? value : {};
  return { ...obj, [head]: withValue(obj[head], rest, v) } as T;
}

/** A date ("2026-12-12") and time ("18:00") in WAT (UTC+1 all year) as an ISO instant, or null when either is missing. */
export function watIso(date: string, time: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return null;
  const d = new Date(`${date}T${time}:00+01:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const WAT = { timeZone: "Africa/Lagos" } as const;
const dayOf = (d: Date): string => new Intl.DateTimeFormat("en-CA", { ...WAT, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const HM = new Intl.DateTimeFormat("en-GB", { ...WAT, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const WDM = new Intl.DateTimeFormat("en-GB", { ...WAT, weekday: "short", day: "numeric", month: "short" });

/** When a change takes effect, in a sentence: "the moment you confirm", "18:00 WAT today", "18:00 WAT on Sat 12 Dec". */
export function whenLabel(at: "now" | string, now: Date = new Date()): string {
  if (at === "now") return "the moment you confirm";
  const d = new Date(at);
  const day = dayOf(d) === dayOf(now) ? "today" : `on ${WDM.format(d).replace(",", "")}`;
  return `${HM.format(d)} WAT ${day}`;
}

/**
 * What the change does, a line or two (the drawing's impact text, without its revenue estimates). `current` is the
 * stored value now and `next` the one to store; `ttl` is the quote lifetime in effect, in seconds.
 */
export function impactLines(e: ConfigEditable, current: string, next: number | string, when: string, ttl: string): string[] {
  const key = e.path.join(".");
  const last = e.path.at(-1) ?? "";
  const now = configText(e.unit, current);
  const after = configText(e.unit, String(next));
  const up = Number(next) > Number(current);
  if (key === "cashoutFeeBps") return [`Applies to quotes created after ${when}. Quotes already shown keep ${now} until they expire (${ttl} s).`];
  if (key === "minCashoutUsd" || key === "minSendUsd") {
    const [noun, plural] = key === "minSendUsd" ? ["send", "Sends"] : ["cash-out", "Cash-outs"];
    return [`Applies to ${noun}s started after ${when}. ${up ? `${plural} under ${after} will be blocked with “The smallest ${noun} is ${after}”.` : "Smaller amounts become possible."}`];
  }
  if (key === "quoteTtlSeconds") return [`Applies to quotes created after ${when}. Quotes already shown keep ${now} until they expire.`];
  if (last === "inDailyUsd") return [`Applies from ${when}. Nothing is refused: a case opens the first time a user receives more than ${after} in a Lagos day.`];
  if (e.path[0] === "tiers") {
    return [
      `Applies from ${when}. Today's totals carry over, so what a user has already sent out today counts against the new limit.`,
      up ? "Users held back by the old limit can send out more." : "Users above the new limit today can't send out again until 00:00 WAT.",
    ];
  }
  if (key === "adjustmentOwnerAboveUsd") return [`Applies from ${when}. Adjustments of ${after} or more need an Owner to approve. Ones already proposed use the value they were proposed under.`];
  if (key === "adjustmentMaxUsd") return [`Applies from ${when}. Adjustments above ${after} can't be proposed.`];
  return [`Applies from the first reconciliation run after ${when}. Cases already open keep their severity.`];
}

// ---- flags (`vFlags` and `vFlag` in the drawing) ------------------------------------------------------------------

export type FlagKey = keyof FeatureFlags;
type FlagInfo = { desc: string; noun?: string; kill?: { noun: string; text: string } };

/** What each flag does. The two kill switches pause money going out. */
export const FLAG_INFO: Record<FlagKey, FlagInfo> = {
  payoutsPaused: {
    desc: "Pause cash-outs to banks.",
    noun: "Payouts",
    kill: {
      noun: "Payouts",
      text: "Pauses cash-outs for everyone, overriding everything else. Payouts already sent finish. New cash-outs show “Cash-outs are paused. Your money is safe in your balance.”",
    },
  },
  sendsPaused: {
    desc: "Pause sends between Settle users.",
    noun: "Sends",
    kill: { noun: "Sends", text: "Pauses sends for everyone. Sends already made finish. New sends show “Sending is paused. Your money is safe in your balance.”" },
  },
  withdrawalsEnabled: { desc: "Let users withdraw dollars to an address outside Settle." },
  offrampFromAccount: { desc: "Cash out directly from a user's account balance." },
  tier2Enabled: { desc: "Let users verify to Tier 2." },
  tier3Enabled: { desc: "Let users verify to Tier 3 with an ID document." },
  recoveryEnabled: { desc: "Let users recover an account they can't sign in to." },
  tier2RequiresBvn: { desc: "Ask for a BVN as well as a NIN for Tier 2. Off means a NIN alone is enough." },
};

export const isFlagKey = (k: string): k is FlagKey => Object.hasOwn(FLAG_INFO, k);

/** The flags a scheduled version would change, and to what. */
export function flagDiff(now: FeatureFlags, next: FeatureFlags): Array<{ key: FlagKey; to: boolean }> {
  return (Object.keys(next) as FlagKey[]).filter((k) => next[k] !== now[k]).map((k) => ({ key: k, to: next[k] }));
}

/** A flag's value in words: a kill switch is Paused or Running, any other flag On or Off. */
export const flagWord = (key: FlagKey, on: boolean): string => (FLAG_INFO[key].kill ? (on ? "Paused" : "Running") : on ? "On" : "Off");

/** What turning a flag on or off does, for the review. */
export function flagImpact(key: FlagKey, on: boolean): string {
  const extra =
    key === "tier2RequiresBvn"
      ? on
        ? " Tier 2 then asks for a BVN as well as a NIN."
        : " Tier 2 then needs only a NIN."
      : key === "withdrawalsEnabled"
        ? on
          ? " Users can start withdrawals to an outside address."
          : " Users can no longer start withdrawals."
        : "";
  return `Apps pick up the new value on their next request.${extra} Nothing is cached on devices for longer than 60 seconds.`;
}

// ---- history -------------------------------------------------------------------------------------------------------

export type KeyHistoryRow = { version: number; at: string; effectiveFrom: string; actor: string; reason: string; before: string | null; after: string | null };

/** One key's versions from a kind's history (newest first): only those that changed it. */
export function historyOf(rows: readonly ConfigHistoryRow[], path: readonly string[]): KeyHistoryRow[] {
  const key = path.join(".");
  return rows.flatMap((r) => {
    const c = r.changes.find((x) => x.path === key);
    return c ? [{ version: r.version, at: r.at, effectiveFrom: r.effectiveFrom, actor: r.actor, reason: r.reason, before: c.before, after: c.after }] : [];
  });
}
