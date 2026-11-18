import { createHealthTracker, type HealthLoop, type HealthTracker } from "./health.js";
import { runRetentionOnce } from "./loops/retention.js";
import { runChainPollOnce } from "./loops/chainPoll.js";
import { runOutboxOnce } from "./loops/outbox.js";
import { errorName } from "./log.js";
import { DEFAULTS, type WorkerDeps } from "./types.js";

export type Worker = {
  /** Liveness of the outbox and poll loops (stale after 3x their interval plus the handler deadline). */
  health: HealthTracker;
  /** Stops claiming, lets the in-flight message finish (bounded by the handler timeout), then resolves. */
  stop(): Promise<void>;
};

/** Starts the outbox, poll and retention loops immediately. Closing the database and exiting is the caller's job (main.ts). */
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

  const outboxMs = deps.outboxIntervalMs ?? DEFAULTS.outboxIntervalMs;
  const pollMs = deps.pollIntervalMs ?? DEFAULTS.pollIntervalMs;
  const handlerMs = deps.handlerTimeoutMs ?? DEFAULTS.handlerTimeoutMs;
  const health = createHealthTracker(deps.clock, {
    // One slow handler (or RPC scan, bounded by the handler timeout) must not flip /healthz to 503.
    outbox: 3 * outboxMs + handlerMs,
    poll: 3 * pollMs + handlerMs * Math.max(1, deps.chains.length),
  });
  /** After every pass, success or not: the loop is alive. A failed write is logged, never fatal. */
  const beat = async (name: HealthLoop | "retention"): Promise<void> => {
    if (name !== "retention") health.tick(name);
    try {
      const at = deps.clock.now();
      await deps.uow.run((r) => r.ops.heartbeat(name, at));
    } catch (e) {
      deps.log.warn("heartbeat", { name, outcome: "error", errorName: errorName(e) });
    }
  };

  const outboxLoop = async (): Promise<void> => {
    while (!stopping) {
      let handled = 0;
      try {
        handled = await runOutboxOnce(deps, () => stopping);
      } catch (e) {
        deps.log.error("outbox", { outcome: "error", errorName: errorName(e) }, e);
      }
      await beat("outbox");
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
      await beat("poll");
      if (!stopping) await sleep(pollMs);
    }
  };

  const retentionLoop = async (): Promise<void> => {
    while (!stopping) {
      await runRetentionOnce(deps);
      await beat("retention");
      if (!stopping) await sleep(deps.retentionIntervalMs ?? DEFAULTS.retentionIntervalMs);
    }
  };

  const running = Promise.all([outboxLoop(), pollLoop(), retentionLoop()]);
  return {
    health,
    async stop() {
      stopping = true;
      for (const wake of [...wakers]) wake();
      await running;
    },
  };
}
