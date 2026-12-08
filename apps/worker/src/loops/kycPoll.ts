import { completeAwaitingRecoveries, completeRecovery, DOCUMENT_POLL_BATCH, pollDocuments, type DocumentPollCursor } from "@settle/application";
import type { Outcome } from "@settle/contracts";
import type { WorkerDeps } from "../types.js";

/**
 * One pass of the document poll (every `kycPollIntervalMs`, at most `DOCUMENT_POLL_BATCH` checks): asks the
 * identity provider about pending document checks and settles each (`pollDocuments`). An approved recovery
 * document completes its attempt (`completeRecovery`). The cursor is kept between passes, so a full page of checks
 * that never resolve cannot starve the ones behind it; a short page starts the next pass from the oldest again.
 *
 * Each pass first retries completions that failed (`completeAwaitingRecoveries`, a bounded batch): the poll only
 * reads pending checks, so a document it approved whose completion threw would otherwise never complete.
 *
 * One check's or attempt's failure is logged by its id and the pass goes on. Returns whether every check was
 * answered cleanly and nothing threw: an `unknown` answer withholds the heartbeat, so a provider outage shows as a
 * stale `kyc` loop. `complete` is for tests.
 */
export function createKycPoll(
  deps: WorkerDeps,
  complete: (attemptId: string) => Promise<Outcome<unknown>> = (attemptId) => completeRecovery(deps, attemptId),
): () => Promise<boolean> {
  const cursor: DocumentPollCursor = {};
  return async () => {
    const swept = await completeAwaitingRecoveries({ uow: deps.uow, log: deps.log, completeRecovery: complete });
    const polled = await pollDocuments({ ...deps, completeRecovery: complete }, { limit: DOCUMENT_POLL_BATCH, cursor });
    return swept && polled;
  };
}
