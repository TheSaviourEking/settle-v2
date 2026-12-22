import { paymentSentNotice } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { NOTIFY_MAX_ATTEMPTS } from "./notifyPaymentReceived.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How soon to look again for the recipient's receipt. */
const RECEIPT_RETRY_MS = 30_000;

/**
 * Emails the sender of a send that arrived (email only, never SMS). The message carries only the transfer id. While
 * the recipient's receipt is not there yet it is deferred (no attempt counted; `paymentSentNotice` stops waiting after
 * `SENT_RECEIPT_WAIT_MS`). Notifier outcomes are handled like the other notices; nothing but topic and key is logged.
 */
export async function notifyPaymentSent(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const p = msg.payload;
  const transferId = typeof p === "object" && p !== null ? (p as Record<string, unknown>)["transferId"] : undefined;
  if (typeof transferId !== "string" || !UUID.test(transferId)) return failWith("malformed notify.payment_sent payload", 1);
  const notice = await paymentSentNotice(deps, transferId);
  if (!notice.send) {
    if (notice.reason === "no_receipt_yet") return { do: "defer", delayMs: RECEIPT_RETRY_MS };
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: notice.reason });
    return complete;
  }
  const sent = await deps.notifier.send({ channel: "email", to: notice.to, template: notice.template, data: notice.data });
  if (sent.kind === "ok") return complete;
  if (sent.kind === "rejected") {
    deps.log.warn("outbox.notify_rejected", { topic: msg.topic, key: msg.key });
    return complete;
  }
  return failWith("notifier outcome unknown", NOTIFY_MAX_ATTEMPTS);
}
