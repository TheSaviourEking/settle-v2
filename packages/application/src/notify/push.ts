/**
 * Browser push. A notice is queued as ids only, in the transaction that queues its email, and read again when it is
 * sent, so it is true when it arrives. It is extra: nothing here touches an email or a money record.
 *
 * One job (`notify.push`, keyed `{event}:{subjectId}`) fans out to one job per device (`…:{deviceId}`), so a device
 * that could not be reached is retried alone.
 */
import {
  formatNgn,
  formatUsd,
  isPushEndpoint,
  parseUsd,
  PUSH_EVENTS,
  PUSH_MAX_AGE_S,
  renderPush,
  usd,
  type PushData,
  type PushEvent,
  type PushMessage,
  type Usd,
} from "@settle/contracts";
import { lagosDayStart } from "@settle/domain";
import type { Clock, PushKeys, PushSender, Repos, UnitOfWork } from "@settle/ports";
import { lagosDay, limitText, raiseAsk } from "../compliance/notices.js";
import { sha256Hex } from "../identity/crypto.js";
import { moneyOutToday } from "../payouts/options.js";
import { dataFor, stillTrue, type CashoutKind } from "../payouts/notify.js";
import { prefsOf } from "./prefs.js";

export const NOTIFY_PUSH = "notify.push";
/** Devices per person: registering one more drops the oldest. */
export const PUSH_DEVICES_MAX = 10;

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
 * the push keys set, so with no keys nothing is queued.
 */
export async function enqueuePush(r: Repos, n: { event: PushEvent; userId: string; subjectId: string; now: Date }): Promise<void> {
  if ((await r.push.live(n.userId, n.now)).length === 0) return;
  const payload: PushPayload = { event: n.event, userId: n.userId, subjectId: n.subjectId, at: n.now.toISOString() };
  await r.outbox.enqueue({ topic: NOTIFY_PUSH, key: `${n.event}:${n.subjectId}`, payload });
}

/** Whether a day's money out is close to the daily limit: 90% of it or more. */
const isNear = (used: Usd, daily: Usd): boolean => used * 10n >= daily * 9n;

/**
 * In a money-out's own transaction: once per Lagos day, when the day's total (this one included) is close to the
 * daily limit and the person has Limits on. Push only; the limit's email is unchanged.
 */
export async function notePushLimitNear(r: Repos, n: { userId: string; usedAfter: Usd; daily: Usd; now: Date }): Promise<void> {
  if (!isNear(n.usedAfter, n.daily) || !(await prefsOf(r, n.userId)).limits) return;
  await enqueuePush(r, { event: "limit_near", userId: n.userId, subjectId: `${n.userId}:${lagosDay(n.now)}`, now: n.now });
}

export async function savePushSubscription(deps: { uow: UnitOfWork; clock: Clock }, userId: string, sessionId: string, keys: PushKeys): Promise<boolean> {
  if (!isPushEndpoint(keys.endpoint)) return false;
  await deps.uow.run((r) => r.push.save({ ...keys, userId, sessionId, now: deps.clock.now() }, PUSH_DEVICES_MAX));
  return true;
}

export async function removePushSubscription(deps: { uow: UnitOfWork }, userId: string, endpoint: string): Promise<void> {
  await deps.uow.run((r) => r.push.remove(userId, endpoint));
}

/** The SHA-256 of each address this session registered: enough for its browser to know its own, and no more. */
export async function pushDevicesHere(deps: { uow: UnitOfWork }, sessionId: string): Promise<string[]> {
  return (await deps.uow.run((r) => r.push.endpointsOfSession(sessionId))).map(sha256Hex);
}

/** When a sign-in replaces another on the same browser, the earlier person's notifications stop. */
export async function dropPushOfSession(deps: { uow: UnitOfWork }, sessionId: string): Promise<void> {
  await deps.uow.run((r) => r.push.removeOfSession(sessionId));
}

export type PushSkip = "not_configured" | "stale" | "moved_on" | "turned_off" | "not_found" | "no_device" | "bad_endpoint" | "gone" | "rejected";
export type PushDelivery = { do: "done"; skipped?: PushSkip } | { do: "retry" };

type Read = { data: PushData; maxAgeS?: number } | PushSkip;

const bare = (formatted: string): string => formatted.replace(/^[$₦]/, "");

/** The facts of one notice as they are now, or why it is no longer worth sending. */
async function read(r: Repos, p: PushPayload, now: Date): Promise<Read> {
  switch (p.event) {
    case "paid":
    case "received": {
      // A deposit since taken as a cash-out's refund is "back in your balance", not money received.
      if ((await r.deposits.payoutOf(p.subjectId)) !== null) return "moved_on";
      const details = await r.deposits.receiptDetails(p.subjectId);
      const receipt = details ? await r.deposits.findReceipt(details.serial) : null;
      const owner = await r.accounts.getProfile(p.userId);
      if (!details || !receipt || receipt.recipient.username !== owner?.username) return "not_found";
      const name = receipt.payerName ?? "";
      return {
        data: {
          id: p.subjectId,
          serial: details.serial,
          amount: bare(formatUsd(receipt.amount)),
          // A send has its own note; a payer's is their link's.
          note: details.sendNote ?? details.note ?? "",
          payer: name,
          sender: name,
          username: details.senderUsername ?? "",
        },
      };
    }
    case "cashout_done":
    case "cashout_slow":
    case "cashout_returned": {
      // A return is keyed by how it came back as well: a late refund after a release is news of its own.
      const [payoutId = "", via] = p.subjectId.split(":");
      const kind = p.event.slice("cashout_".length) as CashoutKind;
      const payout = await r.payouts.get(payoutId);
      if (!payout || payout.userId !== p.userId) return "not_found";
      if (!stillTrue(kind, via === "release" || via === "refund" ? via : undefined, payout.state)) return "moved_on";
      // The email's own facts, so the two never disagree.
      const email = dataFor(kind, payout, "");
      return {
        data: {
          id: payoutId,
          serial: payout.serial,
          ngn: email["ngnOut"] ?? email["ngnNet"] ?? bare(formatNgn(payout.ngnNetKobo)),
          amount: bare(formatUsd(payout.amountUsd)),
          bank: email["bank"] ?? "",
          last4: email["last4"] ?? "",
          seconds: email["seconds"] ?? "",
        },
      };
    }
    case "request": {
      const n = await r.links.requestNotice(p.subjectId);
      if (!n || n.requestedFrom !== p.userId) return "not_found";
      const left = n.expiresAt === null ? undefined : Math.floor((n.expiresAt.getTime() - now.getTime()) / 1000);
      if (n.status !== "open" || n.dismissedAt !== null || (left !== undefined && left <= 0)) return "moved_on";
      if (!(await prefsOf(r, p.userId)).requests) return "turned_off";
      return {
        data: { id: p.subjectId, requester: n.requesterName, amount: bare(formatUsd(n.amount)), note: n.note ?? "" },
        ...(left === undefined ? {} : { maxAgeS: left }),
      };
    }
    case "limit_near": {
      const day = p.subjectId.slice(p.userId.length + 1);
      if (lagosDay(now) !== day) return "moved_on";
      if (!(await prefsOf(r, p.userId)).limits) return "turned_off";
      const profile = await r.accounts.getCashoutProfile(p.userId);
      if (!profile) return "not_found";
      const tiers = (await r.config.effective("limit_tiers", now)).value.tiers;
      const daily = parseUsd(tiers[String(profile.tier) as "1" | "2" | "3"].dailyUsd);
      const used = await moneyOutToday(r, p.userId, now);
      if (!isNear(used, daily)) return "moved_on";
      const flags = (await r.config.effective("feature_flags", now)).value;
      const { nextTier, ask } = await raiseAsk(r, p.userId, profile.tier, flags);
      return {
        data: {
          id: p.subjectId,
          left: bare(formatUsd(usd(daily > used ? daily - used : 0n))).replace(/\.00$/, ""),
          daily: bare(formatUsd(daily)).replace(/\.00$/, ""),
          ask,
          nextDaily: nextTier ? limitText(tiers[nextTier].dailyUsd) : "",
        },
        // Untrue once the limit resets at Lagos midnight.
        maxAgeS: Math.floor((lagosDayStart(now).getTime() + 86_400_000 - now.getTime()) / 1000),
      };
    }
    case "new_device":
      // Defined, with its words, for the sign-in notice; nothing queues it yet.
      return "not_found";
  }
}

export type PushDeps = { uow: UnitOfWork; clock: Clock; push: PushSender | undefined; webOrigin: string; siteOrigin: string };

/**
 * One `notify.push` job. Without a `deviceId` it queues one job per live device; with one it sends to that device.
 * The facts, the person's switches and the device are all read now.
 */
export async function deliverPush(deps: PushDeps, p: PushPayload): Promise<PushDelivery> {
  const skip = (skipped: PushSkip): PushDelivery => ({ do: "done", skipped });
  const sender = deps.push;
  if (!sender) return skip("not_configured");
  const now = deps.clock.now();
  const age = Math.max(0, Math.floor((now.getTime() - Date.parse(p.at)) / 1000));
  if (age >= PUSH_MAX_AGE_S[p.event]) return skip("stale");

  const step = await deps.uow.run(async (r): Promise<PushSkip | "fanned_out" | { device: PushKeys & { id: string }; message: PushMessage }> => {
    const device = p.deviceId === undefined ? undefined : await r.push.liveOne(p.deviceId, p.userId, now);
    if (p.deviceId !== undefined && !device) return "no_device";
    if (device && !isPushEndpoint(device.endpoint)) {
      await r.push.removeById(device.id);
      return "bad_endpoint";
    }
    const facts = await read(r, p, now);
    if (typeof facts === "string") return facts;
    if (!device) {
      for (const d of await r.push.live(p.userId, now)) {
        await r.outbox.enqueue({ topic: NOTIFY_PUSH, key: `${p.event}:${p.subjectId}:${d.id}`, payload: { ...p, deviceId: d.id } });
      }
      return "fanned_out";
    }
    const { hideAmounts } = await prefsOf(r, p.userId);
    const message = renderPush(p.event, facts.data, { hideAmounts, origins: { app: deps.webOrigin, site: deps.siteOrigin } });
    // What is left of the notice's life: a phone that was off does not get yesterday's news.
    message.ttlSeconds = Math.max(1, Math.min(message.ttlSeconds - age, facts.maxAgeS ?? Number.MAX_SAFE_INTEGER));
    return { device, message };
  });
  if (step === "fanned_out") return { do: "done" };
  if (typeof step === "string") return skip(step);

  const { id, endpoint, p256dh, auth } = step.device;
  const sent = await sender.send({ endpoint, p256dh, auth }, step.message);
  if (sent.kind === "ok") return { do: "done" };
  if (sent.kind === "unknown") return { do: "retry" };
  if (sent.code !== "PUSH_GONE") return skip("rejected");
  await deps.uow.run((r) => r.push.removeById(id));
  return skip("gone");
}
