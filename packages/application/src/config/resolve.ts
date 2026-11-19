import { limitsConflictWithRisk, type FeatureFlags, type FeeSchedule, type LimitTiers, type RiskSettings, type Versioned } from "@settle/contracts";
import type { Clock, UnitOfWork } from "@settle/ports";

export type ResolvedConfig = {
  fee: Versioned<FeeSchedule>;
  limits: Versioned<LimitTiers>;
  risk: Versioned<RiskSettings>;
  flags: Versioned<FeatureFlags>;
};

/**
 * The config in effect now, all four kinds read in one transaction so they are a consistent snapshot.
 * Callers record each `version` with whatever they decide from it. Throws `ConfigMissingError` if a kind has none, and an Error if the minimum cash-out exceeds tier 1's per-transaction limit.
 */
export async function resolveConfig(uow: UnitOfWork, clock: Clock): Promise<ResolvedConfig> {
  const at = clock.now();
  const config = await uow.run(async (r) => ({
    fee: await r.config.effective("fee_schedule", at),
    limits: await r.config.effective("limit_tiers", at),
    risk: await r.config.effective("risk_settings", at),
    flags: await r.config.effective("feature_flags", at),
  }));
  // Each kind is valid alone; this is the one rule that spans two. Fail closed rather than quote with a config no one could satisfy.
  const conflict = limitsConflictWithRisk(config.limits.value, config.risk.value);
  if (conflict) throw new Error(`Incoherent config (limits v${config.limits.version}, risk v${config.risk.version}): ${conflict}`);
  return config;
}
