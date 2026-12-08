import { z } from "zod";
import { parseUsd } from "./money.js";

export const CONFIG_KINDS = ["fee_schedule", "limit_tiers", "risk_settings", "feature_flags"] as const;
export type ConfigKind = (typeof CONFIG_KINDS)[number];

/** A decimal USD string ("200.00"), at most 6 fractional digits, as `parseUsd` accepts. */
function isUsd(s: string): boolean {
  try {
    parseUsd(s);
    return true;
  } catch {
    return false;
  }
}
const usdString = z.string().refine(isUsd, { message: "must be a decimal USD amount such as \"200.00\"" });

const seconds = z.number().int().min(0).max(86_400);
const bps = z.number().int().min(0).max(10_000);

const tier = z
  .object({
    dailyUsd: usdString,
    perTxUsd: usdString,
    /** Money in: a review threshold, never a refusal. A day's receipts above it open a case for ops. */
    inDailyUsd: usdString,
  })
  .strict();

export const feeScheduleShape = z.object({ cashoutFeeBps: z.number().int().min(0).max(1000) }).strict();
const positiveUsd = (s: string): boolean => parseUsd(s) > 0n;

/** Limits are positive, a single transaction fits in a day, and a higher tier never gets less than a lower one. */
export const limitTiersShape = z
  .object({ tiers: z.object({ "1": tier, "2": tier, "3": tier }).strict() })
  .strict()
  .superRefine((v, ctx) => {
    const issue = (path: Array<string | number>, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    const order = ["1", "2", "3"] as const;
    for (const k of order) {
      const t = v.tiers[k];
      // usdString already ran for every field; skip a tier whose amounts did not parse.
      if (!isUsd(t.dailyUsd) || !isUsd(t.perTxUsd)) continue;
      if (isUsd(t.inDailyUsd) && !positiveUsd(t.inDailyUsd)) issue(["tiers", k, "inDailyUsd"], "must be greater than 0");
      if (!positiveUsd(t.dailyUsd)) issue(["tiers", k, "dailyUsd"], "must be greater than 0");
      if (!positiveUsd(t.perTxUsd)) issue(["tiers", k, "perTxUsd"], "must be greater than 0");
      if (parseUsd(t.perTxUsd) > parseUsd(t.dailyUsd)) issue(["tiers", k, "perTxUsd"], "must not exceed dailyUsd");
    }
    for (const field of ["dailyUsd", "perTxUsd", "inDailyUsd"] as const) {
      for (let i = 1; i < order.length; i++) {
        const lo = v.tiers[order[i - 1] as "1"][field];
        const hi = v.tiers[order[i] as "1"][field];
        if (isUsd(lo) && isUsd(hi) && parseUsd(hi) < parseUsd(lo)) {
          issue(["tiers", order[i] as string, field], `must not be below tier ${order[i - 1]}`);
        }
      }
    }
  });
export const riskSettingsShape = z
  .object({
    driftToleranceBps: bps,
    quoteTtlSeconds: seconds,
    depositGraceSeconds: seconds,
    fundingStaleSeconds: seconds,
    slowNoticeSeconds: seconds,
    minCashoutUsd: usdString,
    /** The network-cost buffer reserved on a send: estimate x this / 10 000 (1.0x to 5.0x). */
    sendFeeBufferBps: z.number().int().min(10_000).max(50_000),
    /** The smallest network-cost buffer, whatever the estimate. */
    sendFeeMinUsd: usdString,
    minSendUsd: usdString,
    /** A `sending` transfer older than this becomes `send_unknown`. */
    sendStaleSeconds: seconds,
    /** How long an unknown transfer is searched for on chain before it goes to review (1 hour to 7 days). */
    sendResolveSeconds: z.number().int().min(3_600).max(604_800),
    /** How long a newly saved withdrawal address waits before it can be used. */
    withdrawCoolingOffSeconds: seconds,
    /** How long money cannot leave after recovery changes a sign-in contact. */
    recoveryHoldSeconds: seconds,
    /** How long a recovery attempt stays open. */
    recoveryAttemptSeconds: seconds,
    /** How long an "it wasn't me" link works (1 hour to 90 days). */
    notMeTokenTtlSeconds: z.number().int().min(3_600).max(7_776_000),
    /** The least name-match confidence (0 to 100) a BVN confirmation needs to pass on its own; below it a person reviews. */
    bvnMinConfidence: z.number().int().min(50).max(100),
    /** The fewest unique addresses a downloaded sanctions list may hold before it replaces the stored one. */
    sanctionsMinAddresses: z.number().int().min(1),
    /** The largest drop, in percent of the stored list (in total and per address family), a new list may make. */
    sanctionsMaxDropPct: z.number().int().min(1).max(100),
  })
  .strict()
  .superRefine((v, ctx) => {
    for (const k of ["minCashoutUsd", "sendFeeMinUsd", "minSendUsd"] as const) {
      if (isUsd(v[k]) && !positiveUsd(v[k])) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: "must be greater than 0" });
      }
    }
  });
export const featureFlagsShape = z
  .object({
    payoutsPaused: z.boolean(),
    offrampFromAccount: z.boolean(),
    /** Kill switch for new sends and withdrawals. */
    sendsPaused: z.boolean(),
    /** Withdrawals to an external wallet; off until a screening provider exists. */
    withdrawalsEnabled: z.boolean(),
    /** Verifying a NIN (and a BVN, with `tier2RequiresBvn`) to reach Tier 2. */
    tier2Enabled: z.boolean(),
    /** Verifying an ID document to reach Tier 3; off until a document vendor is wired. */
    tier3Enabled: z.boolean(),
    /** Account recovery for someone who lost their sign-in contact. */
    recoveryEnabled: z.boolean(),
    /** Tier 2 asks for a BVN confirmed against the NIN's person as well as the NIN; off, the NIN alone is enough. */
    tier2RequiresBvn: z.boolean(),
  })
  .strict();

export type FeeSchedule = z.infer<typeof feeScheduleShape>;
export type LimitTiers = z.infer<typeof limitTiersShape>;
export type RiskSettings = z.infer<typeof riskSettingsShape>;
export type FeatureFlags = z.infer<typeof featureFlagsShape>;

/**
 * The rule that spans two config kinds: the smallest cash-out, and the smallest send, must fit the
 * lowest tier's per-transaction limit, or no one on that tier could ever do it. Returns the problem, or null.
 */
export function limitsConflictWithRisk(limits: LimitTiers, risk: RiskSettings): string | null {
  const perTx = parseUsd(limits.tiers["1"].perTxUsd);
  if (parseUsd(risk.minCashoutUsd) > perTx) return "minCashoutUsd exceeds tier 1 perTxUsd";
  if (parseUsd(risk.minSendUsd) > perTx) return "minSendUsd exceeds tier 1 perTxUsd";
  return null;
}

export type ConfigValueMap = {
  fee_schedule: FeeSchedule;
  limit_tiers: LimitTiers;
  risk_settings: RiskSettings;
  feature_flags: FeatureFlags;
};
export type ConfigValue<K extends ConfigKind> = ConfigValueMap[K];

/** Unknown keys are rejected (`.strict()`): a typo in an operator's JSON never silently drops a setting. */
export const CONFIG_SHAPES: { [K in ConfigKind]: z.ZodType<ConfigValueMap[K], z.ZodTypeDef, unknown> } = {
  fee_schedule: feeScheduleShape,
  limit_tiers: limitTiersShape,
  risk_settings: riskSettingsShape,
  feature_flags: featureFlagsShape,
};

export const isConfigKind = (s: string): s is ConfigKind => (CONFIG_KINDS as readonly string[]).includes(s);

export type Versioned<T> = { version: number; value: T };

export class ConfigMissingError extends Error {
  constructor(kind: ConfigKind) {
    super(`no ${kind} config version is in effect`);
    this.name = "ConfigMissingError";
  }
}
