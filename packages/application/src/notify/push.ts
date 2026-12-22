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
  PUSH_MAX_AGE_S,
  lagosTime,
  renderPush,
  usd,
  type PushData,
  type PushMessage,
} from "@settle/contracts";
import { describeDevice, lagosDayStart } from "@settle/domain";
import type { Clock, PushKeys, PushSender, Repos, UnitOfWork } from "@settle/ports";
import { lagosDay, limitText, raiseAsk } from "../compliance/notices.js";
import { sha256Hex } from "../identity/crypto.js";
import { deviceToken } from "../identity/devices.js";
import { moneyOutToday } from "../payouts/options.js";
import { dataFor, stillTrue, type CashoutKind } from "../payouts/notify.js";
import { unfrozenAtOf, unfrozenState } from "../recovery/unfrozen.js";
import { prefsOf } from "./prefs.js";
import { isNear } from "./pushLimit.js";
import { NOTIFY_PUSH, type PushPayload } from "./pushQueue.js";

/** Devices per person: registering one more drops the oldest. */
export const PUSH_DEVICES_MAX = 10;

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

export type PushSkip = "not_configured" | "stale" | "moved_on" | "waiting" | "turned_off" | "not_found" | "no_device" | "bad_endpoint" | "gone" | "bad_credentials" | "rejected";
export type PushDelivery = { do: "done"; skipped?: PushSkip } | { do: "retry" };

/** `until`: not true yet, look again then. */
type Read = { data: PushData; maxAgeS?: number } | { until: Date } | PushSkip;

const bare = (formatted: string): string => formatted.replace(/^[$₦]/, "");

/** The facts of one notice as they are now, or why it is no longer worth sending. */
async function read(r: Repos, p: PushPayload, now: Date, notMeTokenSecret: string | undefined): Promise<Read> {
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
    case "unfrozen": {
      const unfrozenAt = unfrozenAtOf(p.userId, p.subjectId);
      if (!unfrozenAt) return "not_found";
      const state = await unfrozenState(r, p.userId, unfrozenAt, now);
      if (state.kind === "wait") return { until: state.until };
      if (state.kind === "skip") return state.reason === "no_user" ? "not_found" : "moved_on";
      return { data: { id: p.subjectId } };
    }
    case "new_device": {
      const s = await r.identity.sessionById(p.subjectId);
      if (!s || s.userId !== p.userId) return "not_found";
      // Sent even if that session has ended: signing straight out must not hide it. Not once its owner has answered.
      if (s.deviceSha256 !== null && (await r.identity.deviceForgotten(s.userId, s.deviceSha256))) return "moved_on";
      // Only a token whose hash the sign-in stored is put in the link: any other would not work.
      const token = notMeTokenSecret ? deviceToken(notMeTokenSecret, s.sessionId) : "";
      return {
        data: {
          id: s.sessionId,
          device: describeDevice(s.userAgent),
          time: lagosTime(s.createdAt.toISOString()).slice(0, 5),
          token: token && sha256Hex(token) === s.notMeSha256 ? token : "",
        },
      };
    }
  }
}

export type PushDeps = { uow: UnitOfWork; clock: Clock; push: PushSender | undefined; webOrigin: string; siteOrigin: string; notMeTokenSecret?: string | undefined };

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
    // A sign-in notice never goes to the browser that signed in, which holds the link to sign itself out.
    const about = p.event === "new_device" ? await r.identity.sessionById(p.subjectId) : null;
    const except = p.event === "new_device" ? { sessionId: p.subjectId, deviceSha256: about?.deviceSha256 ?? null } : undefined;
    const device = p.deviceId === undefined ? undefined : await r.push.liveOne(p.deviceId, p.userId, now, except);
    if (p.deviceId !== undefined && !device) return "no_device";
    if (device && !isPushEndpoint(device.endpoint)) {
      await r.push.removeById(device.id);
      return "bad_endpoint";
    }
    const facts = await read(r, p, now, deps.notMeTokenSecret);
    if (typeof facts === "string") return facts;
    if ("until" in facts) {
      // A new job, dated from then: this one would be stale by the time it is true.
      const until = facts.until.toISOString();
      const key = `${p.event}:${p.subjectId}:${p.deviceId === undefined ? "" : `${p.deviceId}:`}${until}`;
      await r.outbox.enqueue({ topic: NOTIFY_PUSH, key, payload: { ...p, at: until }, availableAt: facts.until });
      return "waiting";
    }
    if (!device) {
      for (const d of await r.push.live(p.userId, now, except)) {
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
  // Our keys, not their device, so the row is kept. Every push fails this way with wrong keys; after a change of keys,
  // each one to a browser still subscribed with the old pair does, until it opens the app and subscribes again.
  if (sent.code === "PROVIDER_UNAVAILABLE") return skip("bad_credentials");
  if (sent.code !== "PUSH_GONE") return skip("rejected");
  await deps.uow.run((r) => r.push.removeById(id));
  return skip("gone");
}
