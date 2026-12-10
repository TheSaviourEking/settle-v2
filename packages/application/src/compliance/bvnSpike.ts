import type { Clock, Logger, UnitOfWork } from "@settle/ports";

/**
 * A run of BVN lookups that find nobody is the sign of a broken identity provider or a bad integration, not of
 * users mistyping: alert when, within the window, at least `minNotFound` answers were `not_found` and they are at
 * least `minShare` of all answers.
 */
export const BVN_SPIKE = { windowMs: 3_600_000, minNotFound: 5, minShare: 0.5 } as const;

export type BvnSpikeDeps = { uow: UnitOfWork; clock: Clock; log: Logger };

/**
 * Logs `kyc.bvn_not_found_spike` (error level, counts only) when both thresholds are met and no alert went out in the
 * last hour. Returns the new `lastAlertAt`: now after an alert, else `lastAlertAt` unchanged.
 */
export async function checkBvnSpike(deps: BvnSpikeDeps, lastAlertAt: Date | null): Promise<Date | null> {
  const now = deps.clock.now();
  const { answered, notFound } = await deps.uow.run((r) => r.compliance.bvnOutcomesSince(new Date(now.getTime() - BVN_SPIKE.windowMs)));
  if (notFound < BVN_SPIKE.minNotFound || answered === 0 || notFound / answered < BVN_SPIKE.minShare) return lastAlertAt;
  if (lastAlertAt && now.getTime() - lastAlertAt.getTime() < BVN_SPIKE.windowMs) return lastAlertAt;
  deps.log.error("kyc.bvn_not_found_spike", { notFound, answered });
  return now;
}
