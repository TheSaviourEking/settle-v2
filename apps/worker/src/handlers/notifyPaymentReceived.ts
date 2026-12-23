import { formatUsd, usd } from "@settle/contracts";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { afterSend } from "./afterSend.js";

export const NOTIFY_MAX_ATTEMPTS = 5;

type Payload = {
  userId: string;
  depositId: string | null;
  serial: string | null;
  amount: string;
  payerName: string | null;
  /** `send`: money from another Settle user (the comms "Received money"), with the sender's note. */
  via: "send" | null;
  note: string | null;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parse(payload: unknown): Payload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p["userId"] !== "string" || typeof p["amount"] !== "string" || !/^\d+$/.test(p["amount"])) return null;
  const payerName = typeof p["payerName"] === "string" ? p["payerName"] : null;
  const depositId = typeof p["depositId"] === "string" && UUID.test(p["depositId"]) ? p["depositId"] : null;
  const serial = typeof p["serial"] === "string" ? p["serial"] : null;
  const via = p["via"] === "send" ? "send" : null;
  const note = typeof p["note"] === "string" ? p["note"] : null;
  return { userId: p["userId"], depositId, serial, amount: p["amount"], payerName, via, note };
}

/**
 * Tells the user they were paid, by email only: the message holds an amount, so a phone-only person's job
 * completes without sending. Notifier outcomes are handled by `afterSend`: a refused message is final, an
 * unavailable sender or an unknown outcome is retried a bounded number of times.
 * Nothing here (contact, amount, name) is ever logged or stored in an error.
 */
export async function notifyPaymentReceived(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const n = parse(msg.payload);
  if (!n) return failWith("malformed notify.payment_received payload", 1);
  const { contact, refund, receiptName, details } = await deps.uow.run(async (r) => ({
    contact: await r.accounts.contactOf(n.userId),
    // Read at send time: a deposit since taken as a cash-out's refund is "back in your balance", not "you got paid".
    refund: n.depositId !== null && (await r.deposits.payoutOf(n.depositId)) !== null,
    // Read at send time too: a send's name may have been filled on the receipt after this was queued.
    receiptName: n.serial !== null ? ((await r.deposits.findReceipt(n.serial))?.payerName ?? null) : null,
    details: n.depositId !== null ? await r.deposits.receiptDetails(n.depositId) : null,
  }));
  if (refund) {
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: "refund" });
    return complete;
  }
  if (!contact) {
    // Permanent, but not silent: dead-letter it so it stays visible.
    return failWith("user has no contact", 1);
  }
  if (contact.kind !== "email") {
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: "no_email" });
    return complete;
  }
  // A payer's receipt and its link's note, or who sent it.
  const extra: Record<string, string> = {};
  if (details) {
    if (n.via === "send") {
      if (details.senderUsername) extra["from"] = details.senderUsername;
    } else {
      extra["serial"] = details.serial;
      if (details.note) extra["note"] = details.note;
    }
    extra["paidAt"] = details.createdAt.toISOString();
  }
  // With no name, `payer` is left out: the template says "Someone" and promises nobody a copy of the receipt.
  const payer = receiptName ?? n.payerName;
  const sent = await deps.notifier.send({
    channel: "email",
    to: contact.value,
    template: "payment_received",
    data: {
      amount: formatUsd(usd(BigInt(n.amount))),
      ...(payer ? { payer } : {}),
      ...(n.via === "send" ? { via: "send", ...(n.serial ? { serial: n.serial } : {}), ...(n.note ? { note: n.note } : {}) } : {}),
      ...extra,
    },
  });
  return afterSend(deps, msg, sent, NOTIFY_MAX_ATTEMPTS);
}
