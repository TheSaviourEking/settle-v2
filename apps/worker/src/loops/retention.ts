import { RECON_OBSERVATION_RETENTION_MS, type RetentionKind } from "@settle/ports";
import { errorName } from "../log.js";
import type { WorkerDeps } from "../types.js";

export const RETENTION_BATCH = 1_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** How long after its cutoff column each table keeps rows. */
export const RETENTION: ReadonlyArray<{ kind: RetentionKind; ageMs: number }> = [
  { kind: "rate_events", ageMs: 48 * HOUR },
  { kind: "sign_in_codes", ageMs: 7 * DAY },
  { kind: "step_up_codes", ageMs: 7 * DAY },
  { kind: "sessions", ageMs: 30 * DAY },
  { kind: "recovery_attempts", ageMs: 30 * DAY },
  // The same constant bounds how far back `previousReading` looks: a purged run's silence must never read as "none".
  { kind: "recon_observations", ageMs: RECON_OBSERVATION_RETENTION_MS },
];

/** One purge pass: batches of 1,000 per table until a batch comes back short. Never throws. */
export async function runRetentionOnce(deps: WorkerDeps): Promise<Partial<Record<RetentionKind, number>>> {
  const deleted: Partial<Record<RetentionKind, number>> = {};
  for (const { kind, ageMs } of RETENTION) {
    try {
      const cutoff = new Date(deps.clock.now().getTime() - ageMs);
      let total = 0;
      for (;;) {
        const n = await deps.uow.run((r) => r.ops.purgeBatch(kind, cutoff, RETENTION_BATCH));
        total += n;
        if (n < RETENTION_BATCH) break;
      }
      deleted[kind] = total;
    } catch (e) {
      deps.log.error("retention", { kind, outcome: "error", errorName: errorName(e) }, e);
    }
  }
  deps.log.info("retention", { outcome: "ok", ...deleted });
  return deleted;
}
