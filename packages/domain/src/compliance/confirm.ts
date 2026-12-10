import type { FieldMatch, IdConfirmation } from "@settle/contracts";

const sure = (f: FieldMatch, minConfidence: number): boolean => f.match && f.confidence !== null && f.confidence >= minConfidence;

/**
 * Our verdict on a BVN confirmation against the NIN's person (D4). The provider only answers field by field.
 *  - `match`: both names match with confidence at least `minConfidence`, and the date of birth matches.
 *  - `no_match`: clearly another person: neither name matches, and the date of birth was answered and differs.
 *  - `partial`: anything else (a person decides). An unknown confidence or no date of birth is never a match, and a
 *    spelling difference alone is never `no_match`.
 */
export function confirmVerdict(c: IdConfirmation, minConfidence: number): "match" | "partial" | "no_match" {
  if (sure(c.firstName, minConfidence) && sure(c.lastName, minConfidence) && c.dob?.match === true) return "match";
  if (!c.firstName.match && !c.lastName.match && c.dob !== null && !c.dob.match) return "no_match";
  return "partial";
}
