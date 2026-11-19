import type { Usd } from "@settle/contracts";
import type { Repos } from "@settle/ports";
import { applyTransition, type Alerts } from "./applyTransition.js";

const RACE_TRIES = 5;

/**
 * D7: a deposit of at least the payout's amount to a user with a payout in `returning` is that payout's
 * refund. In the deposit's own transaction (already credited to available), the oldest returning payout
 * takes it: the deposit points at the payout and the payout becomes `returned`.
 * False when there is no returning payout, the deposit is smaller than its amount (a payer's payment, not
 * a short refund: the payout keeps waiting, and the 48 h stuck flag covers a refund that never comes), or
 * it keeps moving under us: the deposit is then an ordinary payment. Matching never undoes or blocks the
 * credit. A link that does not take (the deposit is already linked) throws, rolling the transaction back.
 */
export async function linkRefund(r: Repos, alerts: Alerts, d: { depositId: string; userId: string; amount: Usd; now: Date }): Promise<boolean> {
  for (let tries = 0; tries < RACE_TRIES; tries++) {
    const p = await r.payouts.oldestReturning(d.userId);
    if (!p || d.amount < p.amountUsd) return false;
    const a = await applyTransition(r, p, { t: "refund_observed", full: true }, { now: d.now, alerts });
    if (a.result === "conflict") continue; // another refund or writer moved it: look again
    if (!(await r.deposits.linkPayout(d.depositId, p.id))) throw new Error(`deposit ${d.depositId} could not be linked to payout ${p.id}`);
    return true;
  }
  return false;
}
