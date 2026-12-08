import { DOCUMENT_POLL_BATCH, pollDocuments } from "@settle/application";
import type { WorkerDeps } from "../types.js";

/**
 * One pass of the document poll (every `kycPollIntervalMs`, at most `DOCUMENT_POLL_BATCH` checks): asks the
 * identity provider about pending document checks and settles each (`pollDocuments`). One check's failure is
 * logged by its id and the pass goes on. Returns whether every check was answered cleanly: an `unknown` answer
 * withholds the heartbeat, so a provider outage shows as a stale `kyc` loop.
 */
export function createKycPoll(deps: WorkerDeps): () => Promise<boolean> {
  return () => pollDocuments(deps, DOCUMENT_POLL_BATCH);
}
