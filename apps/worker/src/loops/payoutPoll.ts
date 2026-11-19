import {
  flagStuckPayouts,
  FUNDING_UNSEEN,
  LATE_WATCH_MS,
  resolveFunding,
  sendSlowNotices,
  trackPayout,
  watchLateFunding,
} from "@settle/application";
import type { PayoutState } from "@settle/contracts";
import type { PayoutCursor, PayoutRecord } from "@settle/ports";
import { errorName } from "../log.js";
import { DEFAULTS, type WorkerDeps } from "../types.js";

const TRACKED: readonly PayoutState[] = ["initiated", "funded", "processing"];
const FUNDING: readonly PayoutState[] = ["funding", "funding_unknown"];

/**
 * One pass of the payout poll (every 5 s, at most `payoutBatch` payouts per sweep):
 * 1. tracks the provider status of `funded`, `processing` and from-account `initiated` payouts
 *    (a deposit-address payout is still waiting for its own funding job)
 * 2. resolves `funding` and `funding_unknown` (`resolveFunding`, with its chain-evidence rules)
 * 3. watches, for 7 days, the deposit address of payouts released because their funding was never seen
 * 4. sends the slow notice once
 * 5. flags payouts stuck 48 h in `funding_unknown` or `returning` for review, once
 * Tracking and funding page through their states with a cursor, so payouts whose status never changes
 * (and so are never re-dated) cannot starve the rest. One payout's failure is logged and the pass goes
 * on. Returns whether every step ran without an error.
 */
export function createPayoutPoll(deps: WorkerDeps): () => Promise<boolean> {
  const limit = DEFAULTS.payoutBatch;
  const cursors = new Map<string, PayoutCursor>();

  const page = async (sweep: string, states: readonly PayoutState[]): Promise<PayoutRecord[]> => {
    const rows = await deps.uow.run((r) => r.payouts.listActive(states, limit, cursors.get(sweep)));
    const last = rows.at(-1);
    if (last && rows.length === limit) cursors.set(sweep, { updatedAt: last.updatedAt, id: last.id });
    else cursors.delete(sweep);
    return rows;
  };

  return async () => {
    let ok = true;
    const step = async (sweep: string, run: () => Promise<unknown>, payoutId?: string): Promise<void> => {
      try {
        await run();
      } catch (e) {
        ok = false;
        deps.log.error("payout.poll", { sweep, ...(payoutId ? { payoutId } : {}), outcome: "error", errorName: errorName(e) }, e);
      }
    };
    const each = async (sweep: string, list: () => Promise<PayoutRecord[]>, run: (p: PayoutRecord) => Promise<unknown>): Promise<void> => {
      let rows: PayoutRecord[] = [];
      await step(sweep, async () => {
        rows = await list();
      });
      for (const p of rows) await step(sweep, () => run(p), p.id);
    };

    await each(
      "track",
      async () => (await page("track", TRACKED)).filter((p) => p.state !== "initiated" || p.fundingMode === "from_account"),
      (p) => trackPayout(deps, p.id),
    );
    await each("funding", () => page("funding", FUNDING), (p) => resolveFunding(deps, p));
    await each(
      "late_watch",
      () => deps.uow.run((r) => r.payouts.listFailedSince(FUNDING_UNSEEN, new Date(deps.clock.now().getTime() - LATE_WATCH_MS), limit)),
      (p) => watchLateFunding(deps, p),
    );
    // After tracking: a payout that has just landed is never told it is slow.
    await step("slow", () => sendSlowNotices(deps, limit));
    await step("stuck", () => flagStuckPayouts(deps, limit));
    return ok;
  };
}
