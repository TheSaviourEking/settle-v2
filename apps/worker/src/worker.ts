import { runChainPollOnce } from "./loops/chainPoll.js";
import { runOutboxOnce } from "./loops/outbox.js";
import { errorName } from "./log.js";
import { DEFAULTS, type WorkerDeps } from "./types.js";

export type Worker = {
  /** Stops claiming, lets the in-flight message finish (bounded by the handler timeout), then resolves. */
  stop(): Promise<void>;
};

/** Starts both loops immediately. Closing the database and exiting is the caller's job (main.ts). */
export function createWorker(deps: WorkerDeps): Worker {
  let stopping = false;
  const wakers = new Set<() => void>();
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      wakers.add(done);
    });

  const outboxLoop = async (): Promise<void> => {
    while (!stopping) {
      let handled = 0;
      try {
        handled = await runOutboxOnce(deps, () => stopping);
      } catch (e) {
        deps.log.error("outbox", { outcome: "error", errorName: errorName(e) }, e);
      }
      // A full batch means more is probably due: go straight back for it.
      if (handled < (deps.batchLimit ?? DEFAULTS.batchLimit) && !stopping) await sleep(deps.outboxIntervalMs ?? DEFAULTS.outboxIntervalMs);
    }
  };

  const pollLoop = async (): Promise<void> => {
    while (!stopping) {
      for (const chain of deps.chains) {
        if (stopping) break;
        await runChainPollOnce(deps, chain);
      }
      if (!stopping) await sleep(deps.pollIntervalMs ?? DEFAULTS.pollIntervalMs);
    }
  };

  const running = Promise.all([outboxLoop(), pollLoop()]);
  return {
    async stop() {
      stopping = true;
      for (const wake of [...wakers]) wake();
      await running;
    },
  };
}
