import { newId } from "@settle/contracts";
import { RECON_PASS_TIMEOUT_MS, runReconciliation, type ReconRunOutcome } from "@settle/application";
import { DEFAULTS, type WorkerDeps } from "../types.js";

/** Africa/Lagos is UTC+1 all year (no daylight saving). */
const LAGOS_OFFSET_MS = 3_600_000;
/** A scheduled slot is skipped when a run started less than this long before the slot began (a "Run now" at :09). */
const RECENT_RUN_MS = 600_000;
/** How many finished runs the degraded check looks through to find the last two that were not stopped. */
const DEGRADED_LOOKBACK = 10;

/** The next slot boundary strictly after `now`: every `slotMinutes` (15) of the Lagos day, as an instant. */
export function runSlot(now: Date, slotMinutes: number = DEFAULTS.reconSlotMinutes): Date {
  const slotMs = slotMinutes * 60_000;
  const lagos = now.getTime() + LAGOS_OFFSET_MS;
  return new Date((Math.floor(lagos / slotMs) + 1) * slotMs - LAGOS_OFFSET_MS);
}

/**
 * One tick of the recon loop (every `reconTickMs`, 30 s, D5): a requested ("Run now") run first; otherwise a scheduled
 * run once per quarter-hour slot, unless a run started in the slot or less than 10 minutes before it. Returns true when the tick finished (a run, or nothing to do): the caller beats `recon`. A run cut short
 * by `signal` or its deadline ends `failed` (`stopped` or `deadline`). After each run, two failed or partial runs in a
 * row, not counting `stopped` ones, log `recon.run_degraded` (an alert). Warns once, at creation, when Base (the fee
 * wallet's chain) is not among the reconciled chains.
 */
export function createReconTick(deps: WorkerDeps, signal?: AbortSignal): () => Promise<boolean> {
  const slotMinutes = deps.reconSlotMinutes ?? DEFAULTS.reconSlotMinutes;
  // The cash-out fee is paid on Base: without it every run leaves the fee wallet unchecked (and partial).
  if (!deps.chains.includes("base")) deps.log.warn("recon.fee_wallet_unread", { chains: [...deps.chains] });
  const reconDeps = (passSignal: AbortSignal) => ({
    uow: deps.uow,
    clock: deps.clock,
    observer: deps.observer,
    wallet: deps.wallet,
    offramp: deps.offramp,
    feeRecipient: deps.feeRecipient,
    chains: deps.chains,
    log: deps.log,
    signal: passSignal,
  });

  const run = async (i: { runId: string; trigger: "scheduled" | "manual"; requestedBy: string | null }): Promise<ReconRunOutcome> => {
    const deadline = AbortSignal.timeout(RECON_PASS_TIMEOUT_MS);
    const passSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const out = await runReconciliation(reconDeps(passSignal), i);
    deps.log.info("recon.run", { runId: i.runId, trigger: i.trigger, status: out.status, found: out.found, opened: out.opened });
    if (out.status !== "busy") {
      // A run stopped by a shutdown says nothing about the books or the providers: it neither counts nor breaks a streak.
      const recent = await deps.uow.run((r) => r.recon.lastFinished(DEGRADED_LOOKBACK));
      const last = recent.filter((l) => l.errorCode !== "stopped").slice(0, 2);
      if (last.length === 2 && last.every((l) => l.status === "failed" || l.status === "partial")) {
        deps.log.error("recon.run_degraded", { statuses: last.map((l) => l.status) });
      }
    }
    return out;
  };

  return async () => {
    const requested = await deps.uow.run((r) => r.recon.nextRequested());
    if (requested) {
      await run({ runId: requested.id, trigger: "manual", requestedBy: requested.requestedBy });
      return true;
    }
    const now = deps.clock.now();
    const slotStart = runSlot(now, slotMinutes).getTime() - slotMinutes * 60_000;
    // Measured from starts, so a slow scheduled run never makes the next slot skip; a run that started in this slot,
    // or less than 10 minutes before it (a "Run now" at :09), covers it.
    const recent = await deps.uow.run((r) => r.recon.recentRuns(5));
    const covered = recent.some((x) => x.startedAt !== null && x.startedAt.getTime() > slotStart - RECENT_RUN_MS);
    if (!covered) await run({ runId: newId(), trigger: "scheduled", requestedBy: null });
    return true;
  };
}
