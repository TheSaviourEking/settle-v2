import { parseUsd, type Usd } from "@settle/contracts";
import type { Clock, OfframpProvider, UnitOfWork } from "@settle/ports";
import { resolveConfig } from "../config/resolve.js";
import { corridorOf, minCashout } from "./options.js";

export type PublicPricing = {
  feeBps: number;
  /** Null when no corridor is available. */
  minUsd: Usd | null;
  quoteTtlSeconds: number;
  /** `open`: someone can reach this tier today. */
  tiers: Array<{ tier: 1 | 2 | 3; dailyUsd: Usd; open: boolean }>;
  /** Tier 2 asks for a BVN as well as a NIN. */
  tier2RequiresBvn: boolean;
};

/** What the public site says about fees and limits, from the config in effect now. Nothing about any person. */
export async function publicPricing(deps: { uow: UnitOfWork; clock: Clock; offramp: OfframpProvider }): Promise<PublicPricing> {
  const { fee, limits, risk, flags } = await resolveConfig(deps.uow, deps.clock);
  const corridor = corridorOf(deps.offramp);
  const open = { 1: true, 2: flags.value.tier2Enabled, 3: flags.value.tier3Enabled };
  return {
    feeBps: fee.value.cashoutFeeBps,
    minUsd: corridor ? minCashout(risk.value, corridor) : null,
    quoteTtlSeconds: risk.value.quoteTtlSeconds,
    tiers: ([1, 2, 3] as const).map((tier) => ({ tier, dailyUsd: parseUsd(limits.value.tiers[`${tier}`].dailyUsd), open: open[tier] })),
    tier2RequiresBvn: flags.value.tier2RequiresBvn,
  };
}
