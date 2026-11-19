import { handleDepositHint, parseDepositHint } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";

export const DEPOSIT_HINT_MAX_ATTEMPTS = 20;

/** credited/ignored are final; "not conclusive yet" is deferred (re-enqueueing its key would be a no-op). */
export async function depositHint(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const hint = parseDepositHint(msg.payload);
  if (!hint) return failWith("malformed deposit.hint payload", 1);
  const result = await handleDepositHint(
    { uow: deps.uow, clock: deps.clock, observer: deps.observer, random: deps.random, payable: deps.payable, log: deps.log, reporter: deps.reporter },
    hint,
  );
  if (result === "credited" || result === "ignored") return complete;
  return { do: "defer", delayMs: result.retryAfterMs };
}
