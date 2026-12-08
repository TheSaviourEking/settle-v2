import type { FeatureFlags } from "@settle/contracts";

/**
 * The one place the tier is computed. Tier 1 until the second identity check passes; tier 3 once an
 * approved document and a verified address are also on file; tier 2 in between.
 */
export function tierFor(f: { tier2Check: boolean; documentApproved: boolean; hasAddress: boolean }): 1 | 2 | 3 {
  if (!f.tier2Check) return 1;
  return f.documentApproved && f.hasAddress ? 3 : 2;
}

/**
 * The tiers above `tier` a person can verify for now, lowest first. Tier 3 is reached through Tier 2, so with
 * `tier2Enabled` off a Tier 1 person has none; Tier 3 also needs `tier3Enabled`.
 */
export function tiersOpenAbove(tier: number, flags: Pick<FeatureFlags, "tier2Enabled" | "tier3Enabled">): Array<2 | 3> {
  if (tier < 2) return flags.tier2Enabled ? (flags.tier3Enabled ? [2, 3] : [2]) : [];
  if (tier < 3) return flags.tier3Enabled ? [3] : [];
  return [];
}
