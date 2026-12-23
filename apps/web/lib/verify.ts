import { ApiError } from "./api";
import { usdText } from "./cashout";
import { DOCUMENT_NAME, ID_NAMES, isIdKind, joinIdNames, VERIFY, type IdKind } from "./copy";

/** `GET /v1/verify`, as the API sends it. */
export interface VerificationView {
  tier: number;
  /** A tier check still with the provider (never a recovery check). */
  pending: { checkId: string; since: string } | null;
  /** A person is looking at this account's identity. */
  inReview: boolean;
  /** The Tier 2 form's fields, in order; [] when nothing can be checked right now. */
  idKinds: IdKind[];
  /** The Tier 2 IDs a Tier 2 (or higher) account still lacks under today's rules; [] at Tier 1. */
  missing: IdKind[];
  tier3Enabled: boolean;
  /** Recovery by a photo of an ID is offered. */
  recoveryPhoto: boolean;
  /** A refused check to show here, for someone with no email to be told on. */
  refused: "document" | "id" | "id_pair" | null;
}

/** `GET /v1/limits`, as the API sends it: micro-USD strings. */
export interface LimitsView {
  tier: number;
  out: { dailyUsd: string; perTxUsd: string; usedTodayUsd: string; remainingUsd: string; resetsAt: string };
  tiers: Array<{ tier: number; dailyUsd: string; label: string }>;
  next: { tier: number; dailyUsd: string } | null;
  moneyOut: { frozen: boolean; locked: boolean; lockedUntil: string | null };
}

const MICROS = /^\d{1,30}$/;

/** A daily limit as the designs say it: "$2,000", or "$2,000.50" when it has cents. */
export const dailyText = (micros: string): string => usdText(micros).replace(/\.00$/, "");

// ---- where a verify starts and where it goes back to -------------------------------------------------------

/** The three money flows that can send someone to verify (D20), and what "Back" says for each. */
export const RETURN_LABEL = {
  "/cash-out": "Back to your cash out",
  "/send": "Back to your send",
  "/settings/crypto": "Back to sending to a wallet",
} as const;
export type ReturnPath = keyof typeof RETURN_LABEL;

/** `?return=` checked against the three flows, exactly. Anything else (another page, another site) is dropped. */
export function returnPath(value: string | null | undefined): ReturnPath | null {
  return typeof value === "string" && Object.hasOwn(RETURN_LABEL, value) ? (value as ReturnPath) : null;
}

/** Settings › Verify, the one way in, remembering the flow that sent the person there. */
export const verifyHref = (flow: ReturnPath | null): string => (flow ? `/settings/verify?return=${flow}` : "/settings/verify");

export type VerifyEntry =
  | { at: "verified"; tier: number }
  | { at: "review" }
  | { at: "missing"; missing: IdKind[] }
  | { at: "tier3" }
  | { at: "form" }
  | { at: "off" };

/** A check is open: a person is looking at the account, or a tier check is still with the provider. */
export const checkOpen = (v: Pick<VerificationView, "inReview" | "pending">): boolean => v.inReview || v.pending !== null;

/**
 * `/settings/verify` routes by tier, after one rule that comes first at every tier: an open check shows the in-review
 * state, never a form that can only be refused. Then Tier 3 is done. Tier 2 missing an ID is asked for it; Tier 2
 * with nothing missing goes on to Tier 3, or (Tier 3 switched off) is done. Tier 1 gets the Tier 2 form. A form with
 * no field the provider can answer (`idKinds` []) is the "can't check" panel instead.
 */
export function verifyEntry(v: VerificationView): VerifyEntry {
  if (checkOpen(v)) return { at: "review" };
  if (v.tier >= 3) return { at: "verified", tier: v.tier };
  if (v.tier === 2 && v.missing.length > 0) return v.idKinds.length > 0 ? { at: "missing", missing: v.missing } : { at: "off" };
  if (v.tier === 2) return v.tier3Enabled ? { at: "tier3" } : { at: "verified", tier: 2 };
  return v.idKinds.length > 0 ? { at: "form" } : { at: "off" };
}

// ---- the Tier 2 form -----------------------------------------------------------------------------------------

/** `POST /v1/verify/id`: one number per `idKinds` entry, digits only; `bvn` is null when it is not asked. */
export function verifyBody(idKinds: readonly IdKind[], typed: { nin: string; bvn: string }): { nin: string; bvn: string | null } {
  const digits = (s: string): string => s.replace(/\D/g, "");
  return { nin: digits(typed.nin), bvn: idKinds.includes("bvn") ? digits(typed.bvn) : null };
}

/** D20: the one place a missing ID is named (Settings › Verify and the recovery check-up). */
export const missingIdLine = (missing: readonly IdKind[]): string => `Add your ${joinIdNames(missing)}.`;

/** Why a missing ID is asked for: both IDs while today's rules ask for the BVN (it is a field, or it is missing), else the NIN. */
export const missingLede = (v: Pick<VerificationView, "idKinds" | "missing">): string => VERIFY.missingLede(v.idKinds.includes("bvn") || v.missing.includes("bvn"));

/** `{ tier: 1 }`: the NIN was kept, but the rules now also ask for the BVN. Nothing was raised. */
export const verifyMoreLine = (tier1DailyMicros: string): string =>
  `We saved your ${ID_NAMES.nin}. Your limit stays at ${dailyText(tier1DailyMicros)} a day until your ${ID_NAMES.bvn} is checked too.`;

/** The verified Stage's line: what matched, and the new daily limit (left out when it is not known). */
export function verifiedLine(tier: number, kinds: readonly IdKind[], name: string, dailyMicros: string | null): string {
  const what = tier >= 3 ? `A person checked your ${DOCUMENT_NAME} and selfie against your bank name, ${name}.` : `Your ${joinIdNames(kinds)} matched your bank name, ${name}.`;
  return dailyMicros === null ? what : `${what} Cash out and send up to ${dailyText(dailyMicros)} a day.`;
}

/**
 * The daily limit the verified Stage shows: the fresh read's, or (that read failed) the new tier's from the tier table
 * already loaded. Null when neither is known, so the Stage shows no number rather than the old one.
 */
export function verifiedDaily(limits: LimitsView, tier: number, fresh: boolean): string | null {
  if (fresh && limits.tier === tier) return limits.out.dailyUsd;
  return limits.tiers.find((t) => t.tier === tier)?.dailyUsd ?? null;
}

/** `/settings/verify/tier3`: the form, "Sent for checking" (a document with the provider), the in-review copy (any other open case), or away to `/settings/verify`. */
export function tier3Entry(v: VerificationView): "address" | "sent" | "review" | "away" {
  if (v.tier !== 2) return "away";
  // `inReview` does not say which kind of case is open, so it gets the generic in-review copy, never the Tier 3 one.
  if (v.inReview) return "review";
  if (v.pending !== null) return "sent";
  return verifyEntry(v).at === "tier3" ? "address" : "away";
}

/** Codes that mean no answer from the server. */
const NO_ANSWER: ReadonlySet<string> = new Set(["NETWORK", "INTERNAL", "UNKNOWN"]);

export interface VerifyRefusal {
  /** The field `detail.kind` names, or null: the message goes on the form. */
  field: IdKind | null;
  text: string;
}

/**
 * A verify refusal is the API's `message` as it comes, on the field `detail.kind` names or on the form. The one
 * extra is the support line after the NIN name mismatch (a held number is not a mismatch of names). No answer at
 * all says nothing changed.
 */
export function verifyRefusal(e: unknown): VerifyRefusal {
  if (!(e instanceof ApiError) || e.status === 0 || NO_ANSWER.has(e.code)) return { field: null, text: VERIFY.noAnswer };
  const kind = e.detail?.["kind"];
  const field = isIdKind(kind) ? kind : null;
  const nameMismatch = e.code === "ID_MISMATCH" && field === "nin" && e.detail?.["reason"] !== "held";
  return { field, text: nameMismatch ? `${e.message} ${VERIFY.nameMismatchSupport}` : e.message };
}

/** Words that already say where the money is, or that nothing changed. */
const SAYS_SAFE = /\b(balance|money|dollars|unchanged|nothing was (changed|sent))\b/i;

/**
 * A page that could not load: the API's words, ended, and that nothing changed. The shared 429, and a message that
 * already says where the money is, are shown as they come. No answer at all says nothing changed.
 */
export function loadFailure(e: unknown): string {
  if (!(e instanceof ApiError) || e.status === 0 || NO_ANSWER.has(e.code)) return VERIFY.noAnswer;
  if (e.code === "RATE_LIMITED" || e.status === 429) return e.message;
  const m = e.message.trim();
  if (SAYS_SAFE.test(m)) return m;
  return `${/[.!?]$/.test(m) ? m : `${m}.`} ${VERIFY.safe}`;
}

// ---- the in-flow prompt (D20) --------------------------------------------------------------------------------

/**
 * The quiet "verify to raise it" line beside a money-out refusal that carries `detail.verifyDailyUsd`
 * (LIMIT_EXCEEDED, AMOUNT_TOO_LARGE, TIER_REQUIRED). The IDs come from `detail.verifyIds` named by the country
 * config; a Tier 3 hint adds the document. What is left today is in the API's own words above it, so it is not said
 * again. Null for anything else: the refusal's own words stand alone.
 */
export function verifyPromptOf(e: unknown, flow: ReturnPath | null = null): { text: string; href: string } | null {
  if (!(e instanceof ApiError)) return null;
  const d = e.detail;
  const daily = d?.["verifyDailyUsd"];
  if (!d || daily === undefined || !MICROS.test(daily)) return null;
  const ids = (d["verifyIds"] ?? "").split(",").filter(isIdKind);
  const amount = dailyText(daily);
  const line =
    d["verifyTier"] === "3"
      ? ids.length > 0
        ? `Verify your ${joinIdNames(ids)}, then add an ${DOCUMENT_NAME}, to raise it to ${amount} a day.`
        : `Add an ${DOCUMENT_NAME} to raise it to ${amount} a day.`
      : `Verify your ${joinIdNames(ids.length > 0 ? ids : ["nin", "bvn"])} to raise it to ${amount} a day.`;
  return { text: line, href: verifyHref(flow) };
}

/**
 * Settings at Tier 1, "Sending to a crypto wallet?": TIER_REQUIRED's hint, "Verify your NIN and BVN to reach Tier 2,
 * $2,000 a day.", from `detail.verifyTier`, `verifyDailyUsd` and `verifyIds`. Null without a usable hint.
 */
export function tierRequiredLine(e: unknown): string | null {
  if (!(e instanceof ApiError) || e.code !== "TIER_REQUIRED") return null;
  const d = e.detail;
  const daily = d?.["verifyDailyUsd"];
  const tier = d?.["verifyTier"];
  if (!d || daily === undefined || !MICROS.test(daily) || tier === undefined || !/^\d$/.test(tier)) return null;
  const ids = (d["verifyIds"] ?? "").split(",").filter(isIdKind);
  return `Verify your ${joinIdNames(ids.length > 0 ? ids : ["nin", "bvn"])} to reach Tier ${tier}, ${dailyText(daily)} a day.`;
}

// ---- Settings › Limits -----------------------------------------------------------------------------------------

/** "Resets at midnight" when the day ends at the person's own midnight, else the time it does. */
function resetsText(iso: string): string {
  const at = new Date(iso);
  if (at.getHours() === 0 && at.getMinutes() === 0) return "Resets at midnight";
  return `Resets at ${at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
}

/** The figure, the meter and the line under it. `share` is what is left, as a whole percentage of the day. */
export function limitsCopy(l: LimitsView): { left: string; used: string; resets: string; share: number } {
  const daily = BigInt(l.out.dailyUsd);
  const left = BigInt(l.out.remainingUsd);
  return {
    left: usdText(l.out.remainingUsd),
    used: `${usdText(l.out.usedTodayUsd)} used of ${usdText(l.out.dailyUsd)}`,
    resets: resetsText(l.out.resetsAt),
    share: daily > 0n ? Number((left * 100n) / daily) : 0,
  };
}

export type TierState = "here" | "done" | "verify" | "after-tier-2" | "needs-ids" | "checking" | "not-open" | "add-document";

export interface TierRow {
  tier: number;
  daily: string;
  what: string;
  state: TierState;
}

/** "What each tier unlocks", with what the person can do next on each. */
export function tierRows(l: LimitsView, v: VerificationView): TierRow[] {
  return l.tiers.map((t) => {
    const what =
      t.tier === 1
        ? "Your name, checked with your bank. Get paid, cash out and send."
        : t.tier === 2
          ? `Your ${v.idKinds.length > 0 ? joinIdNames(v.idKinds) : t.label}. Takes about two minutes.`
          : `An ${DOCUMENT_NAME} and your address. A person checks it. Most are done within an hour, always within a day.`;
    // An open check comes first, as on /settings/verify: the next tier up is being checked, not offered.
    let state: TierState;
    if (t.tier === l.tier) state = "here";
    else if (t.tier < l.tier) state = "done";
    else if (t.tier === l.tier + 1 && checkOpen(v)) state = "checking";
    else if (t.tier === 2) state = "verify";
    else if (l.tier < 2) state = "after-tier-2";
    else if (v.missing.length > 0) state = "needs-ids";
    else if (!v.tier3Enabled) state = "not-open";
    else state = "add-document";
    return { tier: t.tier, daily: dailyText(t.dailyUsd), what, state };
  });
}

// ---- photos ------------------------------------------------------------------------------------------------------

/** The most pixels a photo keeps on its longer side before upload. */
export const PHOTO_MAX_PX = 2000;
/** The API's limit per photo. */
export const PHOTO_MAX_BYTES = 5 * 1024 * 1024;

/** A photo's size scaled down to fit `max` on its longer side; never enlarged. */
export function fitWithin(width: number, height: number, max: number = PHOTO_MAX_PX): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
