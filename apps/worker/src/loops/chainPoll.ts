import { pollDeposits } from "@settle/application";
import type { Chain } from "@settle/contracts";
import { errorName } from "../log.js";
import { HandlerTimeout, withTimeout } from "../timeout.js";
import { DEFAULTS, type WorkerDeps } from "../types.js";

/**
 * One scan of `chain`. Never throws: a failing poll is logged and the next tick tries again.
 * Returns whether the scan succeeded, so liveness can track the last successful scan.
 */
export async function runChainPollOnce(deps: WorkerDeps, chain: Chain): Promise<boolean> {
  try {
    // Bounded, so a hung RPC can neither stall the loop nor block shutdown.
    const r = await withTimeout(
      pollDeposits({ uow: deps.uow, clock: deps.clock, observer: deps.observer }, chain, { startBlock: deps.baseStartBlock }),
      deps.handlerTimeoutMs ?? DEFAULTS.handlerTimeoutMs,
    );
    if (r === "unknown") {
      deps.log.warn("poll", { chain, outcome: "unknown" });
      return false;
    }
    deps.log.info("poll", { chain, outcome: "ok", hinted: r.hinted });
    return true;
  } catch (e) {
    if (e instanceof HandlerTimeout) deps.log.warn("poll", { chain, outcome: "timeout" });
    else deps.log.error("poll", { chain, outcome: "error", errorName: errorName(e) }, e);
    return false;
  }
}
