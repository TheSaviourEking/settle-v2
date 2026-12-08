import { refreshSanctionsList } from "@settle/application";
import type { WorkerDeps } from "../types.js";

/** One pass may take this long: the list download has 120 s, then the parse and the short write transaction. */
export const SANCTIONS_PASS_TIMEOUT_MS = 180_000;

/**
 * One pass of the sanctions list refresh (every `sanctionsIntervalMs`, an hour): downloads the published list if it
 * changed and replaces our copy, or confirms the stored one (`refreshSanctionsList`). Only a clean pass beats, so a
 * source that keeps failing, or a list the guards keep refusing, shows as a stale `sanctions` loop long before the
 * stored list's 48 h limit makes withdrawals fail closed. `signal` is the worker's stop: it ends a download at once.
 */
export function createSanctionsRefresh(deps: WorkerDeps, signal: AbortSignal): () => Promise<boolean> {
  return () => refreshSanctionsList({ uow: deps.uow, log: deps.log, reporter: deps.reporter, source: deps.sanctionsSource }, signal);
}
