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
  /** Stands for the person signed in; a browser keeps it to know them again. Null when push is not set up. */
  pushOwner?: string | null;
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

const keyBytes = (base64url: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(base64url.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
};

/**
 * Whether this session registered the subscription and it was made with the key in use now. One made with an earlier
 * key is never delivered to.
 */
async function registeredHere(sub: PushSubscription, s: PushSettings): Promise<boolean> {
  if (!s.pushKey) return false;
  const used = sub.options?.applicationServerKey;
  if (!used) return false;
  const made = new Uint8Array(used);
  const key = keyBytes(s.pushKey);
  if (made.length !== key.length || !made.every((byte, i) => byte === key[i])) return false;
  return s.pushHere.includes(await sha256Hex(sub.endpoint));
}

/**
 * The person who turned push on in this browser, so that it comes back when they sign in again (sessions end after
 * 30 days). Where the browser keeps nothing, nothing comes back.
 */
// A sign-out button, when there is one, must remove this too (`turnOffPush`): sessions that only expire keep it.
const MARK = "settle.push";
/** Kept instead of the person while a switch-off is unfinished: the next sync finishes it. No owner is this short. */
const OFF = "off";
const choice = {
  read(): string | null {
    try {
      return localStorage.getItem(MARK);
    } catch {
      return null;
    }
  },
  keep(owner: string): void {
    try {
      localStorage.setItem(MARK, owner);
    } catch {
      // Not kept: they turn it on again by hand.
    }
  },
  /** Switched off here, and not yet done. */
  isOff: (): boolean => choice.read() === OFF,
  forget(): void {
    try {
      localStorage.removeItem(MARK);
    } catch {
      // A browser that refuses this refuses the read too.
    }
  },
};

/** What this browser can do, told without asking anyone. */
export function thisDevice(subscribedHere: boolean): Device {
  const can = supported();
  return {
    supported: can,
    // An iPad on iPadOS calls itself a Mac, and has a touch screen.
    ios: /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1),
    standalone: window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true,
    permission: can ? Notification.permission : "default",
    subscribedHere,
  };
}

export async function readDevice(settings: PushSettings): Promise<PushState> {
  const sub = supported() ? await subscription().catch(() => null) : null;
  return pushState(settings.pushKey, thisDevice(sub !== null && (await registeredHere(sub, settings))));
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

/** The settings row names this device only when push is on in it. */
export const notifyMeta = (state: PushState): string => (state === "on" ? "Email and this device" : "Email");

/** For an account with no email: what reaches it instead, as this device and the Requests switch stand. */
export function noEmailText(device: PushState, pushSetUp: boolean, requests: boolean): string {
  if (!pushSetUp) return "These go to your email, and your account doesn't have one yet. Some security notices still come by text message.";
  const base = "Your account doesn't have an email yet, so nothing is emailed to you. Some security notices still come by text message.";
  if (device === "off") return `${base} Turn on notifications below to hear about money${requests ? " and requests" : ""}.`;
  if (device === "on") return `${base} ${requests ? "Money and requests reach this device as notifications." : "Money notifications reach this device."}`;
  return base;
}

/** Told to the parts of the page that say whether this device has push. */
export const PUSH_CHANGED = "settle:push";
const changed = () => void window.dispatchEvent(new Event(PUSH_CHANGED));

/**
 * One change at a time across this browser's tabs: on, off and the sync on opening each read the subscription and
 * then act on it. A browser without `navigator.locks` runs them as they come.
 */
const locked = <T>(work: () => Promise<T>): Promise<T> => (navigator.locks?.request ? (navigator.locks.request("settle.push", work) as Promise<T>) : work());

/**
 * Subscribes this browser afresh, so one an earlier person left behind is never reused, and registers it for the
 * session. `stillWanted` is asked just before it is sent.
 */
async function register(key: string, owner: string, stillWanted: () => boolean): Promise<void> {
  const sub = await withDeadline(
    (async () => {
      await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
      const registration = await navigator.serviceWorker.ready;
      await (await registration.pushManager.getSubscription())?.unsubscribe();
      return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
    })(),
  );
  if (!stillWanted()) {
    await sub.unsubscribe();
    return;
  }
  const { endpoint, keys } = sub.toJSON();
  try {
    await api("/notifications/push", {
      method: "POST",
      body: JSON.stringify({ endpoint, p256dh: keys?.["p256dh"], auth: keys?.["auth"], owner }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    // It may or may not have been saved. Without the browser's half nothing can arrive, so "off" stays true: a
    // saved one is answered "gone" by the push service and dropped.
    await sub.unsubscribe();
    throw e;
  }
}

/**
 * Turns push on. Call it from the press itself: a browser asks for permission only then. A dismissed or refused
 * question changes nothing. `stillWanted` says whether the person has since said no: then nothing is left on.
 */
export async function turnOnPush(key: string, owner: string, stillWanted: () => boolean = () => true): Promise<void> {
  // The question first, outside the lock: a browser asks only straight from the press.
  if ((await Notification.requestPermission()) !== "granted" || !stillWanted()) return;
  // An unfinished switch-off is over: this press is the newer choice. One kept from here on is newer still.
  if (choice.isOff()) choice.forget();
  await locked(async () => {
    await register(key, owner, stillWanted);
    // Another tab may have switched it off meanwhile, and been closed while it waited.
    if (stillWanted() && !choice.isOff()) {
      choice.keep(owner);
      changed();
      return;
    }
    // Said no while it was being saved. Where it never was, this finds nothing to remove.
    try {
      await remove();
    } catch {
      // The API was not told. Without the browser's half nothing can arrive, and a saved one is dropped as "gone".
      await (await subscription())?.unsubscribe();
      choice.forget();
      changed();
    }
  });
}

/**
 * Turns push off. The choice is kept first, before any wait, so that a tab closed or a request lost half way leaves
 * the rest to the next sync. The API forgets the subscription before the browser does, so "off" is never shown while
 * it is still sent to.
 */
export async function turnOffPush(): Promise<void> {
  // At once, so a sync already under way stops before it sends.
  choice.keep(OFF);
  await locked(remove);
}

async function remove(): Promise<void> {
  // Again under the lock: a turning on that held it may have kept the person since.
  choice.keep(OFF);
  const sub = await subscription();
  if (sub) {
    await api("/notifications/push", { method: "DELETE", body: JSON.stringify({ endpoint: sub.endpoint }), signal: AbortSignal.timeout(TIMEOUT_MS) });
    await sub.unsubscribe();
  }
  choice.forget();
  if (sub) changed();
}

async function sync(): Promise<void> {
  try {
    if (!supported()) return;
    // Switched off here, and the tab closed or the request failed before it was done.
    if (choice.isOff()) return await remove();
    const granted = Notification.permission === "granted";
    if (!granted) choice.forget();
    let sub = await subscription();
    if (!sub && !choice.read()) return;
    const settings = await api<PushSettings>("/notifications", { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const { pushKey, pushOwner } = settings;
    if (!pushKey) return;
    if (sub && !(await registeredHere(sub, settings))) {
      await sub.unsubscribe();
      sub = null;
    }
    if (sub || !granted || !pushOwner || choice.read() !== pushOwner) return;
    // The same person, back again. Asked once more before sending: another tab may have switched it off.
    await register(pushKey, pushOwner, () => choice.read() === pushOwner);
    changed();
  } catch {
    // Signed out, offline or refused: nothing is turned on, and the API's own session check still holds.
  }
}

let syncing: Promise<void> | undefined;

/**
 * Run when the signed-in app opens, and before a page says what this device does. A subscription this session did not
 * register, or one made with an earlier key, is dropped. Then, when the person signed in is the one who turned push
 * on here and permission still stands, it is registered again without asking. Anyone else gets nothing.
 */
export function syncPush(): Promise<void> {
  syncing ??= locked(sync).finally(() => {
    syncing = undefined;
  });
  return syncing;
}
