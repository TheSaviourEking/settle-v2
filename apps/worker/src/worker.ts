import { NOTIFY_PUSH, NOTIFY_STATEMENT, RECON_PASS_TIMEOUT_MS } from "@settle/application";
import { createHealthTracker, type HealthLoop, type HealthTracker } from "./health.js";
import { runRetentionOnce } from "./loops/retention.js";
import { runChainPollOnce } from "./loops/chainPoll.js";
import { runOutboxOnce } from "./loops/outbox.js";
import { createKycPoll } from "./loops/kycPoll.js";
import { createMonitors } from "./loops/monitors.js";
import { createSanctionsRefresh, SANCTIONS_PASS_TIMEOUT_MS } from "./loops/sanctions.js";
import { createStatements } from "./loops/statements.js";
import { createPayoutPoll } from "./loops/payoutPoll.js";
import { createReconTick } from "./loops/recon.js";
import { createTransferPoll } from "./loops/transferPoll.js";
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
   * Liveness of the outbox loop (every pass), of the poll loop's last successful scan and of the payout,
   * transfer, document and sanctions loops' last clean pass (stale after 3x their interval plus the pass deadline):
   * scans that keep failing make poll stale, payout passes that keep failing make payouts stale, a document provider
   * that keeps answering unknown makes kyc stale, and a sanctions list that cannot be refreshed makes sanctions stale.
   */
  health: HealthTracker;
  /**
   * Stops claiming, cuts a sanctions list download short, lets the in-flight message finish (bounded by the handler
   * timeout), then resolves.
   */
  stop(): Promise<void>;
};

/** Starts the outbox, push, statement mail, chain poll, payout poll, transfer poll, document poll, sanctions, monitors, statements, recon and retention loops (recon after one tick). Closing the database and exiting is the caller's job (main.ts). */
export function createWorker(deps: WorkerDeps): Worker {
  let stopping = false;
  /** Aborted by stop(): work that can be cut short (the sanctions list download) ends at once. */
  const stopper = new AbortController();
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
  const kycMs = deps.kycPollIntervalMs ?? DEFAULTS.kycPollIntervalMs;
  const sanctionsMs = deps.sanctionsIntervalMs ?? DEFAULTS.sanctionsIntervalMs;
  const monitorsMs = deps.monitorsIntervalMs ?? DEFAULTS.monitorsIntervalMs;
  const reconTickMs = deps.reconTickMs ?? DEFAULTS.reconTickMs;
  const statementsMs = deps.statementsIntervalMs ?? DEFAULTS.statementsIntervalMs;
  const reconSlotMs = (deps.reconSlotMinutes ?? DEFAULTS.reconSlotMinutes) * 60_000;
  const health = createHealthTracker(deps.clock, {
    // One slow handler (or RPC scan, bounded by the handler timeout) must not flip /healthz to 503.
    outbox: 3 * outboxMs + handlerMs,
    poll: 3 * pollMs + handlerMs * Math.max(1, deps.chains.length),
    payouts: 3 * payoutMs + handlerMs,
    transfers: 3 * payoutMs + handlerMs,
    kyc: 3 * kycMs + handlerMs,
    // About 3 h: red long before the stored list's 48 h limit makes withdrawals fail closed.
    sanctions: 3 * sanctionsMs + SANCTIONS_PASS_TIMEOUT_MS,
    monitors: 3 * monitorsMs + handlerMs,
    statements: 3 * statementsMs + handlerMs,
    // It beats on every tick, idle or not; a run holds the loop for up to its 10-minute deadline.
    recon: 3 * reconSlotMs + RECON_PASS_TIMEOUT_MS,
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
        handled = await runOutboxOnce(deps, () => stopping, { except: [NOTIFY_PUSH, NOTIFY_STATEMENT] });
      } catch (e) {
        deps.log.error("outbox", { outcome: "error", errorName: errorName(e) }, e);
      }
      await beat("outbox");
      // A full batch means more is probably due: go straight back for it.
      if (handled < (deps.batchLimit ?? DEFAULTS.batchLimit) && !stopping) await sleep(deps.outboxIntervalMs ?? DEFAULTS.outboxIntervalMs);
    }
  };

  /**
   * Push has a lane of its own, so a slow push service delays no email and no money job. It beats nothing: push is
   * extra, and its trouble must not report the worker unhealthy.
   */
  const pushLoop = async (): Promise<void> => {
    while (!stopping) {
      let handled = 0;
      try {
        handled = await runOutboxOnce(deps, () => stopping, { only: [NOTIFY_PUSH] });
      } catch (e) {
        deps.log.error("outbox.push", { outcome: "error", errorName: errorName(e) }, e);
      }
      if (handled < (deps.batchLimit ?? DEFAULTS.batchLimit) && !stopping) await sleep(outboxMs);
    }
  };

  /** The statement emails have a lane of their own too: up to 200 a minute on the 1st, behind no one's money job. */
  const statementMailLoop = async (): Promise<void> => {
    while (!stopping) {
      let handled = 0;
      try {
        handled = await runOutboxOnce(deps, () => stopping, { only: [NOTIFY_STATEMENT] });
      } catch (e) {
        deps.log.error("outbox.statements", { outcome: "error", errorName: errorName(e) }, e);
      }
      if (handled < (deps.batchLimit ?? DEFAULTS.batchLimit) && !stopping) await sleep(outboxMs);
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

  /**
   * A poll loop, every `everyMs` (the payout interval unless given). A pass gets `timeoutMs` (the handler timeout
   * unless given); one abandoned by the timeout may still be running: no second pass starts until it settles. Only a
   * pass that finished cleanly, in time, beats.
   */
  const pollEvery = (
    name: "payouts" | "transfers" | "kyc" | "sanctions" | "monitors" | "statements",
    event: string,
    poll: () => Promise<boolean>,
    everyMs: number = payoutMs,
    timeoutMs: number = handlerMs,
  ) => async (): Promise<void> => {
    let current: Promise<boolean> | null = null;
    while (!stopping) {
      if (!current) {
        const pass = poll().catch((e: unknown) => {
          deps.log.error(event, { outcome: "error", errorName: errorName(e) }, e);
          return false;
        });
        current = pass;
        void pass.finally(() => {
          if (current === pass) current = null;
        });
        try {
          if (await withTimeout(pass, timeoutMs)) await beat(name);
        } catch (e) {
          if (e instanceof HandlerTimeout) deps.log.warn(event, { outcome: "timeout" });
        }
      }
      if (!stopping) await sleep(everyMs);
    }
  };
  const payoutLoop = pollEvery("payouts", "payout.poll", createPayoutPoll(deps));
  // Sends and withdrawals: resolution and fee measurement keep running while sends are paused.
  const transferLoop = pollEvery("transfers", "transfer.poll", createTransferPoll(deps));
  // Document checks: an unknown answer from the identity provider withholds the beat.
  const kycLoop = pollEvery("kyc", "kyc.poll", createKycPoll(deps), kycMs);
  // The sanctions list: at start-up, then hourly. A pass that is cut short by stop() or fails withholds the beat.
  const sanctionsLoop = pollEvery("sanctions", "sanctions.refresh", createSanctionsRefresh(deps, stopper.signal), sanctionsMs, SANCTIONS_PASS_TIMEOUT_MS);
  // Ops monitors: at start-up, then every 15 minutes.
  const monitorsLoop = pollEvery("monitors", "monitors.run", createMonitors(deps), monitorsMs);
  // The monthly statement: queues the month just ended, from 08:00 Lagos on the 1st to the end of the 7th.
  const statementsLoop = pollEvery("statements", "statements.queue", createStatements(deps), statementsMs);

  /**
   * Reconciliation (D5): every `reconTickMs` (30 s), a requested run or a due quarter-hour one. The first tick waits one
   * interval, so a worker that starts and stops at once never begins a 10-minute run. stop() cuts a run short (it ends
   * `failed`); a tick that throws withholds the beat.
   */
  const reconTick = createReconTick(deps, stopper.signal);
  const reconLoop = async (): Promise<void> => {
    while (!stopping) {
      await sleep(reconTickMs);
      if (stopping) break;
      try {
        if (await reconTick()) await beat("recon");
      } catch (e) {
        deps.log.error("recon.tick", { outcome: "error", errorName: errorName(e) }, e);
      }
    }
  };

  const retentionLoop = async (): Promise<void> => {
    while (!stopping) {
      await runRetentionOnce(deps);
      await beat("retention");
      if (!stopping) await sleep(deps.retentionIntervalMs ?? DEFAULTS.retentionIntervalMs);
    }
  };

  const running = Promise.all([outboxLoop(), pushLoop(), statementMailLoop(), pollLoop(), payoutLoop(), transferLoop(), kycLoop(), sanctionsLoop(), monitorsLoop(), statementsLoop(), reconLoop(), retentionLoop()]);
  return {
    health,
    async stop() {
      stopping = true;
      stopper.abort();
      for (const wake of [...wakers]) wake();
      await running;
    },
  };
}
