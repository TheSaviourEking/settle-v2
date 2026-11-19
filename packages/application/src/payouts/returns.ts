import type { Usd } from "@settle/contracts";
import type { Repos } from "@settle/ports";
import { applyTransition, type Alerts } from "./applyTransition.js";

const RACE_TRIES = 5;

/**
 * D7: a deposit to a user with a payout in `returning` is that payout's refund. In the deposit's own
 * transaction (already credited to available), the oldest returning payout takes it: the deposit points
 * at the payout and the payout becomes `returned` (or `needs_review` when less came back than went out).
 * False when there is no returning payout, or it keeps moving under us: the deposit is then an ordinary
 * payment. Matching never undoes or blocks the credit.
 */
export async function linkRefund(r: Repos, alerts: Alerts, d: { depositId: string; userId: string; amount: Usd; now: Date }): Promise<boolean> {
  for (let tries = 0; tries < RACE_TRIES; tries++) {
    const p = await r.payouts.oldestReturning(d.userId);
    if (!p) return false;
    const a = await applyTransition(r, p, { t: "refund_observed", full: d.amount >= p.amountUsd }, { now: d.now, alerts });
    if (a.result === "conflict") continue; // another refund or writer moved it: look again
    await r.deposits.linkPayout(d.depositId, p.id);
    return true;
  }
  return false;
}
