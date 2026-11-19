import { initiatePayout, initiatePayoutDead } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";

/** An `unknown` initiate is retried (the payout id is the provider reference), with backoff, this many times. */
export const PAYOUT_INITIATE_MAX_ATTEMPTS = 10;

/** The payout id of a payout.* message, or undefined if the payload is malformed. */
export const payoutIdOf = (msg: OutboxMessage): string | undefined => {
  const p = msg.payload;
  const id = typeof p === "object" && p !== null ? (p as Record<string, unknown>)["payoutId"] : undefined;
  return typeof id === "string" && id !== "" ? id : undefined;
};

export async function payoutInitiate(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const payoutId = payoutIdOf(msg);
  if (payoutId === undefined) return failWith("malformed payout.initiate payload", 1);
  const step = await initiatePayout(deps, payoutId);
  if (step.do === "defer") return { do: "defer", delayMs: step.ms };
  if (step.do === "retry") return failWith(step.reason, PAYOUT_INITIATE_MAX_ATTEMPTS);
  return complete;
}

/** Out of attempts with no definitive answer: the payout goes to review, the reserve stays held. */
export async function payoutInitiateDead(deps: WorkerDeps, msg: OutboxMessage): Promise<void> {
  const payoutId = payoutIdOf(msg);
  if (payoutId !== undefined) await initiatePayoutDead(deps, payoutId);
}
