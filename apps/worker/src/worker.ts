import { createHealthTracker, type HealthLoop, type HealthTracker } from "./health.js";
import { runRetentionOnce } from "./loops/retention.js";
import { runChainPollOnce } from "./loops/chainPoll.js";
import { runOutboxOnce } from "./loops/outbox.js";
import { createPayoutPoll } from "./loops/payoutPoll.js";
import { HandlerTimeout, withTimeout } from "./timeout.js";
import { errorName } from "./log.js";
import { DEFAULTS, type WorkerDeps } from "./types.js";

type HeartbeatName = HealthLoop | "retention";

/**
 * Writes a loop's heartbeat row (what the api's /readyz reads), at most once per `everyMs` per loop:
 * readyz allows 2 minutes, so a write per pass (every second for the outbox) would be wasted load.
 * Returns whether it wrote. A failed write is logged, never fatal, and retried on the next call.
 */
export function createHeartbeat(
  deps: Pick<WorkerDeps, "uow" | "clock" | "log">,
  everyMs: number = DEFAULTS.heartbeatWriteMs,
): (name: HeartbeatName) => Promise<boolean> {
  const lastWrite = new Map<HeartbeatName, number>();
  return async (name) => {
    const at = deps.clock.now();
    const last = lastWrite.get(name);
    if (last !== undefined && at.getTime() - last < everyMs) return false;
    try {
      await deps.uow.run((r) => r.ops.heartbeat(name, at));
      lastWrite.set(name, at.getTime());
      return true;
    } catch (e) {
      deps.log.warn("heartbeat", { name, outcome: "error", errorName: errorName(e) });
      return false;
    }
  };
}

export type Worker = {
  /**
   * Liveness of the outbox loop (every pass), of the poll loop's last successful scan and of the payout
   * poll's last clean pass (stale after 3x their interval plus the handler deadline): scans that keep
   * failing make poll stale, payout passes that keep failing make payouts stale.
   */
  health: HealthTracker;
  /** Stops claiming, lets the in-flight message finish (bounded by the handler timeout), then resolves. */
  stop(): Promise<void>;
};

/** Starts the outbox, chain poll, payout poll and retention loops immediately. Closing the database and exiting is the caller's job (main.ts). */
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
  const payoutMs = deps.payoutPollIntervalMs ?? DEFAULTS.payoutPollIntervalMs;
  const health = createHealthTracker(deps.clock, {
    // One slow handler (or RPC scan, bounded by the handler timeout) must not flip /healthz to 503.
    outbox: 3 * outboxMs + handlerMs,
    poll: 3 * pollMs + handlerMs * Math.max(1, deps.chains.length),
    payouts: 3 * payoutMs + handlerMs,
  });
  const writeHeartbeat = createHeartbeat(deps, deps.heartbeatWriteMs ?? DEFAULTS.heartbeatWriteMs);
  /** The in-memory tracker ticks on every call; the heartbeat row is written at most every 15 s. */
  const beat = async (name: HeartbeatName): Promise<void> => {
    if (name !== "retention") health.tick(name);
    await writeHeartbeat(name);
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
      let scanned = true;
      for (const chain of deps.chains) {
        if (stopping) break;
        scanned = (await runChainPollOnce(deps, chain)) && scanned;
      }
      // Only a pass whose every scan succeeded counts: a poller that keeps failing is not live.
      if (scanned) await beat("poll");
      if (!stopping) await sleep(pollMs);
    }
  };

  const payoutPoll = createPayoutPoll(deps);
  /** A pass abandoned by the timeout may still be running: no second pass starts until it settles. */
  let payoutPass: Promise<boolean> | null = null;
  const payoutLoop = async (): Promise<void> => {
    while (!stopping) {
      if (!payoutPass) {
        const pass = payoutPoll().catch((e: unknown) => {
          deps.log.error("payout.poll", { outcome: "error", errorName: errorName(e) }, e);
          return false;
        });
        payoutPass = pass;
        void pass.finally(() => {
          if (payoutPass === pass) payoutPass = null;
        });
        try {
          // Only a pass that finished cleanly, in time, counts as live.
          if (await withTimeout(pass, handlerMs)) await beat("payouts");
        } catch (e) {
          if (e instanceof HandlerTimeout) deps.log.warn("payout.poll", { outcome: "timeout" });
        }
      }
      if (!stopping) await sleep(payoutMs);
    }
  };

  const retentionLoop = async (): Promise<void> => {
    while (!stopping) {
      await runRetentionOnce(deps);
      await beat("retention");
      if (!stopping) await sleep(deps.retentionIntervalMs ?? DEFAULTS.retentionIntervalMs);
    }
  };

  const running = Promise.all([outboxLoop(), pollLoop(), payoutLoop(), retentionLoop()]);
  return {
    health,
    async stop() {
      stopping = true;
      for (const wake of [...wakers]) wake();
      await running;
    },
  };
}
