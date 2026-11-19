import type { FeatureFlags, FeeSchedule, LimitTiers, RiskSettings, Versioned } from "@settle/contracts";
import type { Clock, UnitOfWork } from "@settle/ports";

export type ResolvedConfig = {
  fee: Versioned<FeeSchedule>;
  limits: Versioned<LimitTiers>;
  risk: Versioned<RiskSettings>;
  flags: Versioned<FeatureFlags>;
};

/**
 * The config in effect now, all four kinds read in one transaction so they are a consistent snapshot.
 * Callers record each `version` with whatever they decide from it. Throws `ConfigMissingError` if a kind has none.
 */
export function resolveConfig(uow: UnitOfWork, clock: Clock): Promise<ResolvedConfig> {
  const at = clock.now();
  return uow.run(async (r) => ({
    fee: await r.config.effective("fee_schedule", at),
    limits: await r.config.effective("limit_tiers", at),
    risk: await r.config.effective("risk_settings", at),
    flags: await r.config.effective("feature_flags", at),
  }));
}
