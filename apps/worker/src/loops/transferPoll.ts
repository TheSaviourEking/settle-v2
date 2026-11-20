import { resolveTransfers } from "@settle/application";
import type { TransferCursor } from "@settle/ports";
import { DEFAULTS, type WorkerDeps } from "../types.js";

/**
 * One pass of the transfer poll (every `payoutPollIntervalMs`, at most `payoutBatch` transfers per sweep), run
 * whether or not sends are paused: stale `sending` → `send_unknown`; `send_unknown` and `send_unseen` resolved
 * from the chain; `sent` completed with the measured fee. Each sweep keeps its cursor between passes. One
 * transfer's failure is logged and the pass goes on. Returns whether every step ran without an error.
 */
export function createTransferPoll(deps: WorkerDeps): () => Promise<boolean> {
  const cursors = new Map<string, TransferCursor>();
  return () => resolveTransfers(deps, { limit: DEFAULTS.payoutBatch, cursors });
}
