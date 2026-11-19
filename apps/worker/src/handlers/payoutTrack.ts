import { trackPayout } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { payoutIdOf } from "./payoutInitiate.js";

/** A webhook said a payout's provider status changed. Reading a status moves no money, so it may retry. */
export const PAYOUT_TRACK_MAX_ATTEMPTS = 5;

export async function payoutTrack(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const payoutId = payoutIdOf(msg);
  if (payoutId === undefined) return failWith("malformed payout.track payload", 1);
  // A status read that fails changes nothing; the poll keeps tracking the payout either way.
  const result = await trackPayout(deps, payoutId);
  if (result === "conflict") return { do: "defer", delayMs: 1_000 };
  return complete;
}
