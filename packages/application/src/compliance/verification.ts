import { ok, type Outcome, type VerificationView } from "@settle/contracts";
import type { Clock, IdKind, KycProvider, UnitOfWork } from "@settle/ports";
import { refuse } from "../payouts/refusal.js";
import { recoveryPhotoOffered } from "../recovery/attempt.js";
import { missingIdsFor } from "./limits.js";
import { IN_REVIEW_CASES } from "./verifyId.js";

export type VerificationDeps = { uow: UnitOfWork; clock: Clock; kyc: KycProvider };

/**
 * The Tier 2 fields the form asks for, in order: the NIN, and the BVN while `tier2RequiresBvn` is on. None at all
 * when the provider cannot answer one of them (a NIN it cannot look up, or a required BVN it cannot confirm), so
 * the web never offers a form that can only fail.
 */
function idKindsOf(kyc: KycProvider, requiresBvn: boolean): IdKind[] {
  if (!kyc.manifest.idKinds.includes("nin")) return [];
  if (!requiresBvn) return ["nin"];
  return kyc.manifest.confirmKinds.includes("bvn") ? ["nin", "bvn"] : [];
}

/**
 * Settings > Verify: where the person's verification stands. Read in one transaction; nothing personal is read
 * (no number, address or name: `kycStatus` opens nothing).
 *  - `pending`: the newest tier check still with the provider (`pendingCheckOf`: tier2 and tier3 only, never a
 *    recovery check).
 *  - `inReview`: an open case a person is looking at (`IN_REVIEW_CASES`).
 *  - `missing`: the Tier 2 IDs a user at Tier 2 or above lacks under the flag in force (`missingIdsFor`), `[]` at Tier 1.
 *  - `recoveryPhoto`: whether recovery by a photo of an ID is offered (`recoveryPhotoOffered`).
 * NOT_FOUND for an unknown user.
 */
export async function verificationView(deps: VerificationDeps, userId: string): Promise<Outcome<VerificationView>> {
  const now = deps.clock.now();
  const view = await deps.uow.run(async (r): Promise<VerificationView | null> => {
    const profile = await r.accounts.getProfile(userId);
    if (!profile) return null;
    const flags = (await r.config.effective("feature_flags", now)).value;
    const pending = await r.compliance.pendingCheckOf(userId);
    const cases = await r.compliance.openCasesOf(userId);
    return {
      tier: profile.tier,
      pending: pending ? { checkId: pending.checkId, since: pending.since.toISOString() } : null,
      inReview: cases.some((c) => IN_REVIEW_CASES.has(c.kind)),
      idKinds: idKindsOf(deps.kyc, flags.tier2RequiresBvn),
      missing: await missingIdsFor(r, userId, profile.tier, flags),
      tier3Enabled: flags.tier3Enabled,
      recoveryPhoto: recoveryPhotoOffered(deps.kyc),
    };
  });
  return view ? ok(view) : refuse("NOT_FOUND", "Not found");
}
