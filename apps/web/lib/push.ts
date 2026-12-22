/** Browser push in this browser: what the settings page shows, and turning it on and off. */
import { api } from "./api";

export type PushState = "none" | "iphone" | "blocked" | "off" | "on";

export interface Device {
  supported: boolean;
  ios: boolean;
  /** Opened from the home screen. */
  standalone: boolean;
  permission: NotificationPermission;
  /** This browser holds a subscription that this session registered. */
  subscribedHere: boolean;
}

/** What the API says about push, on GET /v1/notifications. */
export interface PushSettings {
  /** The key a browser subscribes with; null when push is not set up. */
  pushKey: string | null;
  /** The SHA-256 of each address this session registered. */
  pushHere: string[];
}

export function pushState(key: string | null, d: Device): PushState {
  if (!key) return "none";
  // Before "supported": a Safari tab on an iPhone has no push until the app is on the home screen.
  if (d.ios && !d.standalone) return "iphone";
  if (!d.supported) return "none";
  if (d.permission === "denied") return "blocked";
  return d.permission === "granted" && d.subscribedHere ? "on" : "off";
}

const supported = (): boolean => typeof navigator !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function subscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

export async function readDevice(settings: PushSettings): Promise<PushState> {
  const can = supported();
  const sub = can ? await subscription().catch(() => null) : null;
  return pushState(settings.pushKey, {
    supported: can,
    // An iPad on iPadOS calls itself a Mac, and has a touch screen.
    ios: /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1),
    standalone: window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true,
    permission: can ? Notification.permission : "default",
    subscribedHere: sub !== null && settings.pushHere.includes(await sha256Hex(sub.endpoint)),
  });
}

/** A request that has had no answer by now is given up on. */
const TIMEOUT_MS = 10_000;

function withDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException("timed out", "TimeoutError")), TIMEOUT_MS);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

const keyBytes = (base64url: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(base64url.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
};

/**
 * Turns push on. Call it from the press itself: a browser asks for permission only then. A dismissed or refused
 * question changes nothing. The browser subscribes afresh, so one an earlier person left behind is never reused.
 */
export async function turnOnPush(key: string): Promise<void> {
  if ((await Notification.requestPermission()) !== "granted") return;
  const sub = await withDeadline(
    (async () => {
      await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
      const registration = await navigator.serviceWorker.ready;
      await (await registration.pushManager.getSubscription())?.unsubscribe();
      return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
    })(),
  );
  const { endpoint, keys } = sub.toJSON();
  try {
    await api("/notifications/push", {
      method: "POST",
      body: JSON.stringify({ endpoint, p256dh: keys?.["p256dh"], auth: keys?.["auth"] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    // It may or may not have been saved. Without the browser's half nothing can arrive, so "off" stays true: a
    // saved one is answered "gone" by the push service and dropped.
    await sub.unsubscribe();
    throw e;
  }
}

/** Turns push off: the API forgets the subscription first, so "off" is never shown while it is still sent to. */
export async function turnOffPush(): Promise<void> {
  const sub = await subscription();
  if (!sub) return;
  await api("/notifications/push", { method: "DELETE", body: JSON.stringify({ endpoint: sub.endpoint }), signal: AbortSignal.timeout(TIMEOUT_MS) });
  await sub.unsubscribe();
}

/**
 * Run when the signed-in app opens: a subscription this session did not register belongs to an earlier sign-in,
 * perhaps another person's, so this browser drops it. When that cannot be told, nothing is changed.
 */
export async function dropStaleSubscription(): Promise<void> {
  try {
    if (!("serviceWorker" in navigator)) return;
    const sub = await subscription();
    if (!sub) return;
    const { pushKey, pushHere } = await api<PushSettings>("/notifications", { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (pushKey && !pushHere.includes(await sha256Hex(sub.endpoint))) await sub.unsubscribe();
  } catch {
    // Signed out, offline or unsupported: the API's own session check still holds.
  }
}
