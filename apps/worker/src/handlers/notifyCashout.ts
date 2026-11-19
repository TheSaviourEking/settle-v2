import { CASHOUT_KINDS, cashoutNotice, type CashoutKind, type ReturnedVia } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { NOTIFY_MAX_ATTEMPTS } from "./notifyPaymentReceived.js";

const VIAS: readonly ReturnedVia[] = ["release", "refund"];

function parse(payload: unknown): { payoutId: string; kind: CashoutKind; via?: ReturnedVia } | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const kind = CASHOUT_KINDS.find((k) => k === p["kind"]);
  if (typeof p["payoutId"] !== "string" || p["payoutId"] === "" || !kind) return null;
  if (p["via"] === undefined) return { payoutId: p["payoutId"], kind };
  const via = VIAS.find((v) => v === p["via"]);
  return via ? { payoutId: p["payoutId"], kind, via } : null;
}

/**
 * Emails the person about their cash-out (email only: SMS is for codes and security). A notice that is
 * no longer true, or a person without an email, completes without sending. Like payment_received, a
 * notifier `rejected` is permanent and `unknown` is retried a bounded number of times. Nothing about
 * the person or the amounts is logged.
 */
export async function notifyCashout(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const n = parse(msg.payload);
  if (!n) return failWith("malformed notify.cashout payload", 1);
  const notice = await cashoutNotice(deps, n.payoutId, n.kind, n.via);
  if (!notice.send) {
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
