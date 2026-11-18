import { formatUsd, usd } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";

export const NOTIFY_MAX_ATTEMPTS = 5;

type Payload = { userId: string; amount: string; payerName: string | null };

function parse(payload: unknown): Payload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p["userId"] !== "string" || typeof p["amount"] !== "string" || !/^\d+$/.test(p["amount"])) return null;
  const payerName = typeof p["payerName"] === "string" ? p["payerName"] : null;
  return { userId: p["userId"], amount: p["amount"], payerName };
}

/**
 * Tells the user they were paid. A notifier `rejected` is permanent (retrying would only spam), so
 * it completes; `unknown` may or may not have been delivered, so it is retried a bounded number of times.
 * Nothing here (contact, amount, name) is ever logged or stored in an error.
 */
export async function notifyPaymentReceived(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const n = parse(msg.payload);
  if (!n) return failWith("malformed notify.payment_received payload", 1);
  const contact = await deps.uow.run((r) => r.accounts.contactOf(n.userId));
  if (!contact) {
    // Permanent, but not silent: dead-letter it so it stays visible.
    return failWith("user has no contact", 1);
  }
  const sent = await deps.notifier.send({
    channel: contact.kind === "email" ? "email" : "sms",
    to: contact.value,
    template: "payment_received",
    data: { amount: formatUsd(usd(BigInt(n.amount))), payer: n.payerName ?? "Someone" },
  });
  if (sent.kind === "ok") return complete;
  if (sent.kind === "rejected") {
    deps.log.warn("outbox.notify_rejected", { topic: msg.topic, key: msg.key });
    return complete;
  }
  return failWith("notifier outcome unknown", NOTIFY_MAX_ATTEMPTS);
}
