import { z } from "zod";
import { parseUsd } from "./money.js";

export const CONFIG_KINDS = ["fee_schedule", "limit_tiers", "risk_settings", "feature_flags"] as const;
export type ConfigKind = (typeof CONFIG_KINDS)[number];

/** A decimal USD string ("200.00"), at most 6 fractional digits, as `parseUsd` accepts. */
const usdString = z.string().refine(
  (s) => {
    try {
      parseUsd(s);
      return true;
    } catch {
      return false;
    }
  },
  { message: "must be a decimal USD amount such as \"200.00\"" },
);

const seconds = z.number().int().min(0).max(86_400);
const bps = z.number().int().min(0).max(10_000);

const tier = z.object({ dailyUsd: usdString, perTxUsd: usdString }).strict();

export const feeScheduleShape = z.object({ cashoutFeeBps: z.number().int().min(0).max(1000) }).strict();
export const limitTiersShape = z
  .object({ tiers: z.object({ "1": tier, "2": tier, "3": tier }).strict() })
  .strict();
export const riskSettingsShape = z
  .object({
    driftToleranceBps: bps,
    quoteTtlSeconds: seconds,
    depositGraceSeconds: seconds,
    fundingStaleSeconds: seconds,
    slowNoticeSeconds: seconds,
    minCashoutUsd: usdString,
  })
  .strict();
export const featureFlagsShape = z
  .object({ payoutsPaused: z.boolean(), offrampFromAccount: z.boolean() })
  .strict();

export type FeeSchedule = z.infer<typeof feeScheduleShape>;
export type LimitTiers = z.infer<typeof limitTiersShape>;
export type RiskSettings = z.infer<typeof riskSettingsShape>;
export type FeatureFlags = z.infer<typeof featureFlagsShape>;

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
