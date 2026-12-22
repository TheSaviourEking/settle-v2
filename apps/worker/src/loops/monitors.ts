import { checkBvnSpike } from "@settle/application";
import type { WorkerDeps } from "../types.js";

/**
 * One pass of the ops monitors (every `monitorsIntervalMs`, 15 minutes): the BVN not-found spike check. The last
 * alert time lives in the closure, so a spike that lasts alerts once an hour, not every pass. A pass that throws
 * withholds the beat (the caller logs it).
 */
export function createMonitors(deps: WorkerDeps): () => Promise<boolean> {
  let lastBvnAlertAt: Date | null = null;
  return async () => {
    lastBvnAlertAt = await checkBvnSpike({ uow: deps.uow, clock: deps.clock, log: deps.log }, lastBvnAlertAt);
    return true;
  };
}
