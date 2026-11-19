import { fundPayout } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { payoutIdOf } from "./payoutInitiate.js";

/**
 * D5: never retried. A handler that throws or times out is dead at once, and that does nothing to money:
 * the payout stays in `funding` until the stale sweep moves it to `funding_unknown`.
 */
export const PAYOUT_FUND_MAX_ATTEMPTS = 1;

export async function payoutFund(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const payoutId = payoutIdOf(msg);
  if (payoutId === undefined) return failWith("malformed payout.fund payload", 1);
  const step = await fundPayout(deps, payoutId);
  // fundPayout only defers before anything is committed (no chain head, or a lost race to retry).
  if (step.do === "defer") return { do: "defer", delayMs: step.ms };
  return complete;
}
