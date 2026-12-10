import type { FeatureFlags } from "@settle/contracts";

/**
 * The one place the tier is computed. Tier 1 until the second identity check passes; tier 3 once every Tier 2 ID
 * is on file and an approved document and a verified address are too; tier 2 in between.
 *  - `tier2Check`: Tier 2 was granted under the rules of its time, or is granted now under the rules in force.
 *    Callers pass `profile.tier >= 2`; for a Tier 2 try they have just applied to a user below Tier 2, whether every
 *    Tier 2 ID the `tier2RequiresBvn` flag in force asks for is now on file (`tier2IdsComplete`). A decision uses
 *    the rules in force when it is made: a NIN-only try made with the flag off and approved after it was turned
 *    on stores the NIN and raises nothing (the user adds the BVN), and turning the flag on lowers no one.
 *  - `tier2IdsComplete`: `missingTier2Ids(kycStatus, tier2RequiresBvn).length === 0`, read in the caller's
 *    transaction after any number it stores. False keeps the answer at 2 at most (R3).
 *  - `documentApproved`: the document being approved now or, for a user already at Tier 2 before this decision,
 *    an approved Tier 3 document on file (`hasApprovedTier3Document`). A user raised from Tier 1 (after
 *    `id:release`, say) never reaches Tier 3 on a document approved before.
 */
export function tierFor(f: { tier2Check: boolean; tier2IdsComplete: boolean; documentApproved: boolean; hasAddress: boolean }): 1 | 2 | 3 {
  if (!f.tier2Check) return 1;
  return f.tier2IdsComplete && f.documentApproved && f.hasAddress ? 3 : 2;
}

/**
 * The Tier 2 IDs the person still has to add, NIN first (D4, D20). With `tier2RequiresBvn` each kind not on file;
 * without it nothing once either ID is held, else a NIN.
 */
export function missingTier2Ids(s: { hasBvn: boolean; hasNin: boolean }, requiresBvn: boolean): Array<"nin" | "bvn"> {
  if (!requiresBvn) return s.hasBvn || s.hasNin ? [] : ["nin"];
  return [...(s.hasNin ? [] : (["nin"] as const)), ...(s.hasBvn ? [] : (["bvn"] as const))];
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
