import { complianceNotice, type CompliancePayload } from "@settle/application";
import type { OutboxMessage } from "@settle/persistence";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { NOTIFY_MAX_ATTEMPTS } from "./notifyPaymentReceived.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = ["bvn", "nin", "nin_bvn", "document"] as const;
const REFUSED_KINDS = ["document", "id", "id_pair"] as const;

function parse(payload: unknown): CompliancePayload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const userId = p["userId"];
  if (!isUuid(userId)) return null;
  const template = p["template"];
  if (template === "verification_review") {
    if (!isUuid(p["checkId"]) || (p["refused"] !== undefined && p["refused"] !== true)) return null;
    if (p["refused"] !== true) return p["refusedKind"] === undefined ? { template, userId, checkId: p["checkId"] } : null;
    // A refusal queued before `refusedKind` existed was a document's: the notice renders it so.
    if (p["refusedKind"] === undefined) return { template, userId, checkId: p["checkId"], refused: true };
    const refusedKind = REFUSED_KINDS.find((k) => k === p["refusedKind"]);
    return refusedKind ? { template, userId, checkId: p["checkId"], refused: true, refusedKind } : null;
  }
  if (template === "limit_reached") {
    const day = p["day"];
    const limit = p["limit"];
    if (typeof day !== "string" || !DAY.test(day) || (limit !== undefined && limit !== "reached" && limit !== "over")) return null;
    return { template, userId, day, ...(limit === undefined ? {} : { limit }) };
  }
  if (template !== "identity_verified") return null;
  const kind = KINDS.find((k) => k === p["kind"]);
  const tier = p["tier"] === 2 || p["tier"] === 3 ? p["tier"] : null;
  const verifiedAt = p["verifiedAt"];
  if (!isUuid(p["checkId"]) || !kind || tier === null || typeof verifiedAt !== "string" || Number.isNaN(Date.parse(verifiedAt))) return null;
  return { template, userId, checkId: p["checkId"], kind, tier, verifiedAt };
}

/**
 * Limits and verification mail (`identity_verified`, `limit_reached`, `verification_review`): email only, to the
 * person's current email contact, with the figures read at send time. A person without an email, or a limit
 * notice whose Lagos day has ended, completes without sending. Like the other notices, a notifier `rejected` is
 * permanent and `unknown` is retried a bounded number of times. Nothing about the person is logged.
 */
export async function notifyCompliance(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const n = parse(msg.payload);
  if (!n) return failWith("malformed notify.compliance payload", 1);
  const notice = await complianceNotice(deps, n);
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
