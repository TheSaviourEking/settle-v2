import { queueStatements } from "@settle/application";
import type { WorkerDeps } from "../types.js";

/**
 * One tick of the statement loop (every `statementsIntervalMs`): from 08:00 Lagos on the 1st to the end of the 7th,
 * queues the month just ended, 200 people a minute across all workers (`queueStatements`). Returns true when the tick finished.
 */
export function createStatements(deps: WorkerDeps): () => Promise<boolean> {
  return async () => {
    const queued = await queueStatements(deps);
    if (queued > 0) deps.log.info("statements.queued", { count: queued });
    return true;
  };
}
