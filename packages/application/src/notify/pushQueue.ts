/**
 * Queueing a push. Apart from delivery, so the money flows that queue one import nothing that imports them.
 * A notice is queued as ids only, in the transaction that queues its email.
 */
import { PUSH_EVENTS, type PushEvent } from "@settle/contracts";
import type { Repos } from "@settle/ports";

export const NOTIFY_PUSH = "notify.push";
/** What goes in the outbox: ids, the event and when it was queued. Never a name, an amount or an address. */
export type PushPayload = { event: PushEvent; userId: string; subjectId: string; at: string; deviceId?: string };

export function parsePushPayload(payload: unknown): PushPayload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const event = PUSH_EVENTS.find((e) => e === p["event"]);
  const { userId, subjectId, at, deviceId } = p;
  if (!event || typeof userId !== "string" || typeof subjectId !== "string" || typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
  if (deviceId !== undefined && typeof deviceId !== "string") return null;
  return { event, userId, subjectId, at, ...(deviceId === undefined ? {} : { deviceId }) };
}

/**
 * Queues a push, in the caller's transaction, for someone who has a device with push on. Nobody can have one without
 * the push keys set, so with no keys nothing is queued. One for later (`availableAt`) is news from then on, and is queued
 * whatever the devices are now: they are read when it is sent.
 */
export async function enqueuePush(r: Repos, n: { event: PushEvent; userId: string; subjectId: string; now: Date; availableAt?: Date }): Promise<void> {
  const later = n.availableAt !== undefined && n.availableAt.getTime() > n.now.getTime() ? n.availableAt : undefined;
  if (!later && (await r.push.live(n.userId, n.now)).length === 0) return;
  const payload: PushPayload = { event: n.event, userId: n.userId, subjectId: n.subjectId, at: (later ?? n.now).toISOString() };
  await r.outbox.enqueue({ topic: NOTIFY_PUSH, key: `${n.event}:${n.subjectId}`, payload, ...(later ? { availableAt: later } : {}) });
}
