import { welcomeNotice } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { afterSend } from "./afterSend.js";
import { NOTIFY_MAX_ATTEMPTS } from "./notifyPaymentReceived.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Mail about the account itself (`welcome`): email only, never SMS, with the name and username read at send time.
 * While the wallet is not ready it is deferred (no attempt counted; `welcomeNotice` picks how long, and stops waiting
 * after `WELCOME_WAIT_MS`). A person without an email completes without sending. Notifier outcomes are
 * handled like the other notices (`afterSend`). Nothing about the person is logged.
 */
export async function notifyAccount(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const p = (typeof msg.payload === "object" && msg.payload !== null ? msg.payload : {}) as Record<string, unknown>;
  const userId = p["userId"];
  if (p["template"] !== "welcome" || typeof userId !== "string" || !UUID.test(userId)) return failWith("malformed notify.account payload", 1);
  const notice = await welcomeNotice(deps, userId);
  if (!notice.send) {
    if (notice.reason === "wallet_not_ready") return { do: "defer", delayMs: notice.retryInMs };
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: notice.reason });
    return complete;
  }
  const sent = await deps.notifier.send({ channel: "email", to: notice.to, template: notice.template, data: notice.data });
  return afterSend(deps, msg, sent, NOTIFY_MAX_ATTEMPTS);
}
