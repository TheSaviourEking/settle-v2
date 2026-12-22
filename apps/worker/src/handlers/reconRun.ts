import type { ReconRunPayload } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";

export const RECON_RUN_MAX_ATTEMPTS = 5;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `RECON_RUN_TOPIC` (`recon.run`, payload `ReconRunPayload`), "Run now" (D5): records a `requested` run and returns. It never runs the reconciliation: a run can take 10 minutes
 * and a handler is cut off at 30 s. The recon loop starts the requested run on its next tick (within 30 s). A run
 * already requested (or this id already taken) writes nothing and completes too.
 */
export async function reconRun(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const p: Partial<Record<keyof ReconRunPayload, unknown>> = typeof msg.payload === "object" && msg.payload !== null ? (msg.payload as Record<string, unknown>) : {};
  const { runId, requestedBy } = p;
  if (typeof runId !== "string" || !UUID.test(runId) || typeof requestedBy !== "string" || !UUID.test(requestedBy)) {
    return failWith("malformed recon.run payload", 1);
  }
  const at = deps.clock.now();
  const recorded = await deps.uow.run((r) => r.recon.requestRun({ id: runId, requestedBy, at }));
  deps.log.info("recon.requested", { runId, outcome: recorded ? "requested" : "already_requested" });
  return complete;
}
