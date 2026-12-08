/**
 * The one place the tier is computed. Tier 1 until the second identity check passes; tier 3 once an
 * approved document and a verified address are also on file; tier 2 in between.
 */
export function tierFor(f: { tier2Check: boolean; documentApproved: boolean; hasAddress: boolean }): 1 | 2 | 3 {
  if (!f.tier2Check) return 1;
  return f.documentApproved && f.hasAddress ? 3 : 2;
}
