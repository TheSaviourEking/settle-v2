import type { Outcome } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";

/** A refusal about the sender (its key, its account, its rate limit, no connection), not the message: it was not sent. */
export const senderUnavailable = (sent: Outcome<void>): boolean => sent.kind === "rejected" && sent.code === "PROVIDER_UNAVAILABLE";

/**
 * What a notice does with its notifier outcome. PROVIDER_UNAVAILABLE was definitely not sent and may work once the
 * sender does, so it is retried like `unknown`, within the topic's own attempts; when they run out the message is
 * dead-lettered, where it is seen. Any other rejection is about the message itself (a bad address, say) and is final.
 */
export function afterSend(deps: Pick<WorkerDeps, "log">, msg: OutboxMessage, sent: Outcome<void>, maxAttempts: number): Action {
  if (sent.kind === "ok") return complete;
  if (sent.kind === "unknown") return failWith("notifier outcome unknown", maxAttempts);
  if (senderUnavailable(sent)) return failWith("sender unavailable", maxAttempts);
  deps.log.warn("outbox.notify_rejected", { topic: msg.topic, key: msg.key });
  return complete;
}
