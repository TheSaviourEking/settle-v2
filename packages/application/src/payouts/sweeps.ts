import type { PayoutState } from "@settle/contracts";
import { NOTIFY_CASHOUT, payoutTx, type PayoutJobDeps } from "./applyTransition.js";

/** A payout sitting this long in `funding_unknown`, or in `returning` with nothing back, needs a person. */
export const STUCK_REVIEW_MS = 48 * 3_600_000;
const STUCK_STATES: readonly PayoutState[] = ["funding_unknown", "returning"];

/**
 * The slow notice (comms: one "taking longer" email, only after `slowNoticeSeconds`): every payout still
 * on its way, never told, older than the threshold of its own risk settings, gets `notify.cashout slow`
 * (key `{id}:slow`) and `slow_notified_at`, in one transaction. Returns how many were sent.
 */
export async function sendSlowNotices(deps: PayoutJobDeps, limit: number): Promise<number> {
  const now = deps.clock.now();
  // Oldest first, so the most overdue are always in the batch; each is checked against its own settings.
  const candidates = await deps.uow.run((r) => r.payouts.listSlow(now, limit));
  let sent = 0;
  for (const p of candidates) {
    const queued = await deps.uow.run(async (r) => {
      const risk = (await r.config.atVersion("risk_settings", p.riskVersion)).value;
      if (now.getTime() - p.createdAt.getTime() <= risk.slowNoticeSeconds * 1000) return false;
      if (!(await r.payouts.markSlowNotified(p.id, now))) return false;
      await r.outbox.enqueue({ topic: NOTIFY_CASHOUT, key: `${p.id}:slow`, payload: { payoutId: p.id, kind: "slow" }, availableAt: now });
      return true;
    });
    if (queued) sent++;
  }
  return sent;
}

/**
 * Flags, once per state, a payout in `funding_unknown` (its funding cannot be resolved) or in `returning`
 * (nothing has come back) for longer than 48 hours. No state change and no money effect: the
 * `review_flagged` marker records that it was raised, and the alert goes out after the commit.
 */
export async function flagStuckPayouts(deps: PayoutJobDeps, limit: number): Promise<number> {
  const now = deps.clock.now();
  const before = new Date(now.getTime() - STUCK_REVIEW_MS);
  let flagged = 0;
  for (const state of STUCK_STATES) {
    const stuck = await deps.uow.run((r) => r.payouts.listStuck(state, before, limit));
    for (const p of stuck) {
      const marked = await payoutTx(deps, async (r, alerts) => {
        if (!(await r.payouts.markReviewFlagged(p.id, state, now))) return false;
        alerts.push(p.id);
        return true;
      });
      if (marked) flagged++;
    }
  }
  return flagged;
}
