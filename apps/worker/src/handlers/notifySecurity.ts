import { withdrawAddressNotice } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { NOTIFY_MAX_ATTEMPTS } from "./notifyPaymentReceived.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Payload = { template: "withdraw_address_added"; userId: string; addressId: string; channel: "email" | "sms" };

function parse(payload: unknown): Payload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (p["template"] !== "withdraw_address_added") return null;
  if (typeof p["userId"] !== "string" || !UUID.test(p["userId"]) || typeof p["addressId"] !== "string" || !UUID.test(p["addressId"])) return null;
  if (p["channel"] !== "email" && p["channel"] !== "sms") return null;
  return { template: p["template"], userId: p["userId"], addressId: p["addressId"], channel: p["channel"] };
}

/**
 * A security notice, on one channel (the use case queues one message per channel, so a retry of one never
 * repeats the other). Security mail goes by email and SMS, to whichever the person has; a channel with no
 * contact completes without sending. The address is named by its label and a shortened form only, and
 * nothing about the person or the address is logged. Notifier outcomes are handled like the other notices.
 */
export async function notifySecurity(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const n = parse(msg.payload);
  if (!n) return failWith("malformed notify.security payload", 1);
  const data = await withdrawAddressNotice(deps, n.userId, n.addressId);
  if (!data) return failWith("withdraw address not found", 1);
  const kind = n.channel === "email" ? "email" : "phone";
  const contact = (await deps.uow.run((r) => r.accounts.contactsOf(n.userId))).find((c) => c.kind === kind);
  if (!contact) {
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: `no_${kind}` });
    return complete;
  }
  const sent = await deps.notifier.send({ channel: n.channel, to: contact.value, template: n.template, data });
  if (sent.kind === "ok") return complete;
  if (sent.kind === "rejected") {
    deps.log.warn("outbox.notify_rejected", { topic: msg.topic, key: msg.key });
    return complete;
  }
  return failWith("notifier outcome unknown", NOTIFY_MAX_ATTEMPTS);
}
