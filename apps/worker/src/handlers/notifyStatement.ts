import { statementNotice } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { NOTIFY_MAX_ATTEMPTS } from "./notifyPaymentReceived.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * Emails one person their month (email only). The message carries the person's id and the month; the switch, the
 * address and the figures are read when it is sent. Notifier outcomes are handled like the other notices; nothing but
 * topic and key is logged.
 */
export async function notifyStatement(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const p = (typeof msg.payload === "object" && msg.payload !== null ? msg.payload : {}) as Record<string, unknown>;
  const { userId, month } = p;
  if (typeof userId !== "string" || !UUID.test(userId) || typeof month !== "string" || !MONTH.test(month)) {
    return failWith("malformed notify.statement payload", 1);
  }
  const notice = await statementNotice(deps, userId, month);
  if (!notice.send) {
    // Never queued for a month that has not ended or an account that was not there: keep it where it is seen.
    if (notice.reason === "no_statement") return failWith("no statement for that month", 1);
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: notice.reason });
    return complete;
  }
  const sent = await deps.notifier.send({ channel: "email", to: notice.to, template: "monthly_statement", data: notice.data });
  if (sent.kind === "ok") return complete;
  if (sent.kind === "rejected") {
    deps.log.warn("outbox.notify_rejected", { topic: msg.topic, key: msg.key });
    return complete;
  }
  return failWith("notifier outcome unknown", NOTIFY_MAX_ATTEMPTS);
}
