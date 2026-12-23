/**
 * Browser push: the words of each notice (the comms design's PUSH table), what it opens, and what a subscription may
 * be. A push is extra: the same event's email is untouched. Values arrive formatted; names and notes are user text,
 * shown as one plain line.
 */
import { arrivedIn } from "./duration.js";
import { z } from "zod";
import type { MessageOrigins } from "./email.js";

export type PushEvent = "paid" | "received" | "cashout_done" | "cashout_slow" | "cashout_returned" | "request" | "new_device" | "limit_near" | "unfrozen";
export const PUSH_EVENTS: readonly PushEvent[] = ["paid", "received", "cashout_done", "cashout_slow", "cashout_returned", "request", "new_device", "limit_near", "unfrozen"];

/**
 * `id` names what the notice is about (the tag is built from it). The rest per event: `payer`/`sender`/`requester`
 * names, `username`, `note`, `amount`/`ngn`/`left`/`daily`/`nextDaily` (bare numbers), `serial`, `bank`, `last4`,
 * `seconds`, `ask` ("Verify your NIN and BVN"), and `device` as `describeDevice` names it ("Chrome on Android", "a new
 * device"), `time` ("21:40") and `token` (signs that device out; only ever in the link, never in the words).
 */
export type PushData = Record<string, string>;

export type PushUrgency = "high" | "normal" | "low";
export interface PushMessage {
  title: string;
  body: string;
  /** An app page. The service worker opens nothing on another origin. */
  url: string;
  /** A later notice with the same tag replaces the earlier one. */
  tag: string;
  urgency: PushUrgency;
  /** How long the push service may hold it for a device that is away. */
  ttlSeconds: number;
}

/** Titles are under 40 characters and bodies under 90. */
const TITLE_MAX = 39;
const BODY_MAX = 89;

const HOUR = 3600;
const DAY = 24 * HOUR;
/** How long each notice stays worth showing: past this it is not sent at all. */
export const PUSH_MAX_AGE_S: Record<PushEvent, number> = {
  paid: DAY,
  received: DAY,
  cashout_done: DAY,
  // "Still on its way" goes stale quickly; the arrival or return replaces it under the same tag.
  cashout_slow: HOUR,
  cashout_returned: DAY,
  request: DAY,
  new_device: DAY,
  limit_near: DAY,
  unfrozen: DAY,
};
const URGENCY: Record<PushEvent, PushUrgency> = {
  paid: "high",
  received: "high",
  cashout_done: "high",
  cashout_slow: "normal",
  cashout_returned: "high",
  request: "normal",
  new_device: "high",
  limit_near: "normal",
  unfrozen: "high",
};

/** User text as one plain line: no control characters and nothing that reverses the reading order. */
const plain = (text: string): string =>
  text
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .trim();

/** `text` in at most `max` code points, ending "…" when cut. */
function clip(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, Math.max(0, max - 1)).join("").trimEnd()}…`;
}

/** `line(value)` in at most `max`, cutting the name or note rather than the words around it. */
function fit(line: (value: string) => string, value: string, max: number): string {
  const over = [...line(value)].length - max;
  if (over <= 0) return line(value);
  return clip(line(clip(value, Math.max(1, [...value].length - over))), max);
}

/** "For {note}." without doubling the note's own full stop. */
const forNote = (note: string, rest: string): string => fit((n) => `For ${n}${n.endsWith("…") ? "" : "."} ${rest}`, note.replace(/[.\s]+$/, ""), BODY_MAX);

interface Words {
  title: string;
  body: string;
  path: string;
  tag: string;
}

function words(event: PushEvent, data: PushData, hide: boolean): Words {
  const d = (key: string): string => plain(data[key] ?? "");
  const page = (prefix: string, serial: string): string => (serial ? `${prefix}/${encodeURIComponent(serial)}` : "/home");
  const bank = (line: (b: string) => string, max: number): string => fit(line, d("bank"), max);
  switch (event) {
    case "paid":
      return {
        title: hide ? "You got paid" : fit((n) => `${n} paid you $${d("amount")}`, d("payer") || "Someone", TITLE_MAX),
        body: hide ? "Open Settle to see who and how much." : d("note") ? forNote(d("note"), "It's in your balance now.") : "It's in your balance now.",
        // The receipt is on the site; the app's address for it redirects there.
        path: page("/r", d("serial")),
        tag: `paid-${d("id")}`,
      };
    case "received": {
      const from = d("username") ? `@${d("username")}` : "";
      return {
        title: hide ? "You got paid" : fit((n) => `${n} sent you $${d("amount")}`, d("sender") || "Someone", TITLE_MAX),
        body: hide ? "Open Settle to see how much." : d("note") ? fit((n) => (from ? `${from} · ${n}` : n), d("note"), BODY_MAX) : from || "It's in your balance now.",
        path: page("/r", d("serial")),
        tag: `paid-${d("id")}`,
      };
    }
    case "cashout_done": {
      const took = arrivedIn(d("seconds"));
      return {
        title: hide ? "Your cash-out arrived" : bank((b) => `₦${d("ngn")} is in ${b} ···${d("last4")}`, TITLE_MAX),
        body: hide ? "Open Settle for the details." : clip(`${took ? `Arrived in ${took}` : "It arrived"}. You sent $${d("amount")}.`, BODY_MAX),
        path: page("/activity", d("serial")),
        tag: `cashout-${d("id")}`,
      };
    }
    case "cashout_slow":
      return {
        title: "Your cash-out is taking longer",
        body: hide ? "It's still on its way. Nothing is lost." : bank((b) => `₦${d("ngn")} to ${b} ···${d("last4")} is still on its way. Nothing is lost.`, BODY_MAX),
        path: page("/activity", d("serial")),
        tag: `cashout-${d("id")}`,
      };
    case "cashout_returned":
      return {
        title: hide ? "Your cash-out didn't go through" : clip(`$${d("amount")} is back in your balance`, TITLE_MAX),
        body: hide
          ? "The money is back in your balance. Nothing is lost."
          : bank((b) => `Your cash-out to ${b} ···${d("last4")} didn't go through. Nothing is lost. Tap to try again.`, BODY_MAX),
        path: page("/activity", d("serial")),
        tag: `cashout-${d("id")}`,
      };
    case "request":
      return {
        title: hide ? "You have a new request" : fit((n) => `${n} requested $${d("amount")}`, d("requester") || "Someone", TITLE_MAX),
        body: hide ? "Open Settle to review it." : d("note") ? forNote(d("note"), "Tap to review and pay.") : "Tap to review and pay.",
        path: "/requests",
        tag: `request-${d("id")}`,
      };
    case "new_device":
      // No amounts in it, so hiding them changes nothing. Device and time only, never a place (D7).
      return {
        title: fit((n) => `New sign-in on ${n}`, d("device") || "a new device", TITLE_MAX),
        body: clip(`At ${d("time")}, Lagos time. If this wasn't you, ${d("token") ? "tap to sign it out" : "email support@settleme.cash"}.`, BODY_MAX),
        // Its own page when the notice carries the token that signs that device out, so the words are true.
        path: d("token") ? `/not-me/device?t=${encodeURIComponent(d("token"))}` : "/settings",
        tag: `signin-${d("id")}`,
      };
    case "unfrozen":
      // No amounts and no names, so hiding changes nothing.
      return { title: "Money can leave your account again", body: "You can cash out, send and withdraw again.", path: "/home", tag: `unfrozen-${d("id")}` };
    case "limit_near": {
      const ask = d("ask");
      return {
        title: hide ? "You're close to today's limit" : clip(`$${d("left")} left of today's $${d("daily")}`, TITLE_MAX),
        body: !ask
          ? "It resets at midnight, Lagos time."
          : hide
            ? fit((a) => `${a} to raise it.`, ask, BODY_MAX)
            : fit((a) => `${a} to raise it to $${d("nextDaily")} a day.`, ask, BODY_MAX),
        path: ask ? "/settings/verify" : "/settings/limits",
        tag: `limit-${d("id")}`,
      };
    }
  }
}

/** One notice. With `hideAmounts` it names nobody and no amount (R33). */
export function renderPush(event: PushEvent, data: PushData, o: { hideAmounts: boolean; origins: MessageOrigins }): PushMessage {
  const w = words(event, data, o.hideAmounts);
  return { title: w.title, body: w.body, url: `${o.origins.app}${w.path}`, tag: w.tag, urgency: URGENCY[event], ttlSeconds: PUSH_MAX_AGE_S[event] };
}

/** The push services of the browsers we support. The worker calls nothing else. */
const PUSH_HOSTS = { exact: ["fcm.googleapis.com"], suffixes: [".push.services.mozilla.com", ".notify.windows.com", ".push.apple.com"] };
export const PUSH_ENDPOINT_MAX = 2048;

/**
 * Whether a subscription's address may be called: https on a browser push service, with no port and no credentials.
 * The address comes from the browser, so it is checked when it is saved and again before every send.
 */
export function isPushEndpoint(endpoint: string): boolean {
  // Printable ASCII with no backslash: nothing a URL parser drops or reads another way.
  if (endpoint.length > PUSH_ENDPOINT_MAX || !/^[\x21-\x5b\x5d-\x7e]+$/.test(endpoint)) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  // The text itself must start this way: a port (even :443) or a user would sit between the host and the path.
  if (url.protocol !== "https:" || !endpoint.startsWith(`https://${url.hostname}/`)) return false;
  return PUSH_HOSTS.exact.includes(url.hostname) || PUSH_HOSTS.suffixes.some((s) => url.hostname.endsWith(s) && url.hostname.length > s.length);
}

const Endpoint = z.string().max(PUSH_ENDPOINT_MAX).refine(isPushEndpoint, "not a push service address");

/** `PushSubscription.toJSON()`, flattened: an uncompressed P-256 point (65 bytes) and a 16-byte secret, base64url. */
export const PushSubscriptionBody = z
  .object({
    endpoint: Endpoint,
    p256dh: z.string().regex(/^B[A-Za-z0-9_-]{86}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    /** The `pushOwner` the browser means to register for: refused when the session is someone else's by now. */
    owner: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();
export const PushRemoveBody = z.object({ endpoint: z.string().min(1).max(PUSH_ENDPOINT_MAX) }).strict();
