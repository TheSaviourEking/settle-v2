import { deliverPush, parsePushPayload } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { NOTIFY_MAX_ATTEMPTS } from "./notifyPaymentReceived.js";

/**
 * One browser push job (`notify.push`): fans a notice out to a person's devices, or sends it to one. What it says is
 * read now. An unknown outcome retries that device only. Nothing but the topic, the key (ids) and a reason is logged.
 */
export async function notifyPush(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const payload = parsePushPayload(msg.payload);
  if (!payload) return failWith("malformed notify.push payload", 1);
  const result = await deliverPush(deps, payload);
  if (result.do === "retry") return failWith("push outcome unknown", NOTIFY_MAX_ATTEMPTS);
  if (result.skipped === "bad_credentials") deps.log.error("push.credentials_refused", { topic: msg.topic, key: msg.key });
  else if (result.skipped) deps.log.info("outbox.push_skipped", { topic: msg.topic, key: msg.key, reason: result.skipped });
  return complete;
}
