import { pollDeposits } from "@settle/application";
import type { Chain } from "@settle/contracts";
import { errorName } from "../log.js";
import type { WorkerDeps } from "../types.js";

/** One scan of `chain`. Never throws: a failing poll is logged and the next tick tries again. */
export async function runChainPollOnce(deps: WorkerDeps, chain: Chain): Promise<void> {
  try {
    const r = await pollDeposits({ uow: deps.uow, clock: deps.clock, observer: deps.observer }, chain, {
      startBlock: deps.baseStartBlock,
    });
    if (r === "unknown") deps.log("poll", { chain, outcome: "unknown" });
    else deps.log("poll", { chain, outcome: "ok", hinted: r.hinted });
  } catch (e) {
    deps.log("poll", { chain, outcome: "error", errorName: errorName(e) });
  }
}
