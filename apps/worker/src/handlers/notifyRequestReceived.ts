import { formatUsd } from "@settle/contracts";
import { prefsOf } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { NOTIFY_MAX_ATTEMPTS } from "./notifyPaymentReceived.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tells a Settle user someone asked them for money. The message carries only the link id; the requester's display
 * name, the amount and the note are read here, when it is sent (never their email or phone). It goes by email only,
 * as it holds an amount: a phone-only person's job completes without sending. A request that is no longer open (paid,
 * closed, expired or dismissed) is not announced, and nor is one to a person who has switched Requests off (read
 * here, at send time): it still shows in the app. Notifier outcomes are handled like the other notices; nothing is
 * logged but the topic and key.
 */
export async function notifyRequestReceived(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const p = msg.payload;
  const linkId = typeof p === "object" && p !== null ? (p as Record<string, unknown>)["linkId"] : undefined;
  if (typeof linkId !== "string" || !UUID.test(linkId)) return failWith("malformed notify.request_received payload", 1);
  const { notice, contact, wanted } = await deps.uow.run(async (r) => {
    const n = await r.links.requestNotice(linkId);
    return { notice: n, contact: n ? await r.accounts.contactOf(n.requestedFrom) : null, wanted: n ? (await prefsOf(r, n.requestedFrom)).requests : false };
  });
  if (!notice) return failWith("request not found", 1);
  const live = notice.status === "open" && notice.dismissedAt === null && (notice.expiresAt === null || notice.expiresAt.getTime() > deps.clock.now().getTime());
  if (!live) {
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: "not_open" });
    return complete;
  }
  if (!contact) return failWith("user has no contact", 1);
  if (contact.kind !== "email") {
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: "no_email" });
    return complete;
  }
  if (!wanted) {
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: "turned_off" });
    return complete;
  }
  const sent = await deps.notifier.send({
    channel: "email",
    to: contact.value,
    template: "request_received",
    data: {
      requester: notice.requesterName,
      amount: formatUsd(notice.amount).replace(/^\$/, ""),
      ...(notice.note ? { note: notice.note } : {}),
      url: `${deps.webOrigin}/requests`,
    },
  });
  if (sent.kind === "ok") return complete;
  if (sent.kind === "rejected") {
    deps.log.warn("outbox.notify_rejected", { topic: msg.topic, key: msg.key });
    return complete;
  }
  return failWith("notifier outcome unknown", NOTIFY_MAX_ATTEMPTS);
}
