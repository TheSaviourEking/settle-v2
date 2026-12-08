import { DOCUMENT_POLL_BATCH, pollDocuments, type DocumentPollCursor } from "@settle/application";
import type { WorkerDeps } from "../types.js";

/**
 * One pass of the document poll (every `kycPollIntervalMs`, at most `DOCUMENT_POLL_BATCH` checks): asks the
 * identity provider about pending document checks and settles each (`pollDocuments`). The cursor is kept between
 * passes, so a full page of checks that never resolve cannot starve the ones behind it; a short page starts the
 * next pass from the oldest again. One check's failure is logged by its id and the pass goes on. Returns whether
 * every check was answered cleanly: an `unknown` answer withholds the heartbeat, so a provider outage shows as a
 * stale `kyc` loop.
 */
export function createKycPoll(deps: WorkerDeps): () => Promise<boolean> {
  const cursor: DocumentPollCursor = {};
  return () => pollDocuments(deps, { limit: DOCUMENT_POLL_BATCH, cursor });
}
