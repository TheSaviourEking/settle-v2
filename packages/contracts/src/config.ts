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
    /** Reconciliation: a difference below this is recorded as information and opens no case. */
    reconInfoBelowUsd: usdString.default("1.00"),
    /** Reconciliation: a payout or transfer still in flight after this long is reported as stuck (5 minutes to 1 day). */
    reconStuckSeconds: z.number().int().min(300).max(86_400).default(1_800),
    /** Reconciliation: the most a payout's actual network cost may differ from its quoted cost before it is a difference. */
    reconPayoutFeeAllowanceUsd: usdString.default("0.50"),
    /** An adjustment of this amount or more needs an Owner to approve it. */
    adjustmentOwnerAboveUsd: usdString.default("100.00"),
    /** The largest adjustment that can be proposed; a proposal above it is refused. */
    adjustmentMaxUsd: usdString.default("10000.00"),
  })
  .strict()
  .superRefine((v, ctx) => {
    for (const k of ["minCashoutUsd", "sendFeeMinUsd", "minSendUsd", "reconInfoBelowUsd", "reconPayoutFeeAllowanceUsd", "adjustmentOwnerAboveUsd", "adjustmentMaxUsd"] as const) {
      if (isUsd(v[k]) && !positiveUsd(v[k])) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: "must be greater than 0" });
      }
    }
    if (isUsd(v.adjustmentMaxUsd) && isUsd(v.adjustmentOwnerAboveUsd) && parseUsd(v.adjustmentMaxUsd) < parseUsd(v.adjustmentOwnerAboveUsd)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["adjustmentMaxUsd"], message: "must be at least adjustmentOwnerAboveUsd" });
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
export function limitsConflictWithRisk(limits: LimitTiers, risk: Pick<RiskSettings, "minCashoutUsd" | "minSendUsd">): string | null {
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

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Every key added to a kind after its first version (migration 0014), with the default the migration that added it
 * seeded: 0020 (Phase 4), then 0026, 0028 and 0029 (Phase 5). A version stored before a key existed lacks it.
 */
const ADDED_RISK_KEYS = {
  sendFeeBufferBps: 15_000,
  sendFeeMinUsd: "0.10",
  minSendUsd: "1.00",
  sendStaleSeconds: 120,
  sendResolveSeconds: 86_400,
  withdrawCoolingOffSeconds: 86_400,
  recoveryHoldSeconds: 86_400,
  recoveryAttemptSeconds: 1_800,
  notMeTokenTtlSeconds: 2_592_000,
  bvnMinConfidence: 90,
  sanctionsMinAddresses: 1_000,
  sanctionsMaxDropPct: 20,
  /** 0035 (Phase 6). */
  reconInfoBelowUsd: "1.00",
  reconStuckSeconds: 1_800,
  reconPayoutFeeAllowanceUsd: "0.50",
  adjustmentOwnerAboveUsd: "100.00",
  adjustmentMaxUsd: "10000.00",
} as const;
const ADDED_FLAGS = { sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true } as const;
/** `inDailyUsd` per tier (0026). */
const ADDED_IN_DAILY: Readonly<Record<string, string>> = { "1": "1000.00", "2": "10000.00", "3": "50000.00" };

/** The stored value with each missing added key filled in; a stored key always wins. */
const withAdded = (added: Readonly<Record<string, unknown>>) => (v: unknown) => (isRecord(v) ? { ...added, ...v } : v);
function withAddedTiers(v: unknown): unknown {
  const tiers = isRecord(v) ? v["tiers"] : undefined;
  if (!isRecord(v) || !isRecord(tiers)) return v;
  const filled = Object.fromEntries(
    Object.entries(tiers).map(([k, t]) => {
      const inDaily = ADDED_IN_DAILY[k];
      return [k, isRecord(t) && inDaily !== undefined ? { inDailyUsd: inDaily, ...t } : t];
    }),
  );
  return { ...v, tiers: filled };
}

/**
 * The shapes for reading a stored version back (`ConfigRepo.atVersion`): a payout, send or quote names the version it
 * was made under, which may predate keys added since. Each added key a version lacks reads as the default its
 * migration seeded; everything else is checked as strictly as `CONFIG_SHAPES`. Never for writing or for the version
 * in effect: those use `CONFIG_SHAPES`, so a value missing a key is refused there.
 */
export const CONFIG_READ_SHAPES: { [K in ConfigKind]: z.ZodType<ConfigValueMap[K], z.ZodTypeDef, unknown> } = {
  fee_schedule: feeScheduleShape,
  limit_tiers: z.preprocess(withAddedTiers, limitTiersShape),
  risk_settings: z.preprocess(withAdded(ADDED_RISK_KEYS), riskSettingsShape),
  feature_flags: z.preprocess(withAdded(ADDED_FLAGS), featureFlagsShape),
};

export const isConfigKind = (s: string): s is ConfigKind => (CONFIG_KINDS as readonly string[]).includes(s);

export type Versioned<T> = { version: number; value: T };

export class ConfigMissingError extends Error {
  constructor(kind: ConfigKind) {
    super(`no ${kind} config version is in effect`);
    this.name = "ConfigMissingError";
  }
}
