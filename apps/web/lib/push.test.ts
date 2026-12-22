import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { noEmailText, notifyMeta, pushState, readDevice, syncPush, turnOffPush, turnOnPush, type Device } from "./push";

const on: Device = { supported: true, ios: false, standalone: false, permission: "granted", subscribedHere: true };

describe("pushState", () => {
  it("is nothing where push is not set up or the browser has none", () => {
    expect(pushState(null, on)).toBe("none");
    expect(pushState("key", { ...on, supported: false })).toBe("none");
    expect(pushState(null, { ...on, ios: true })).toBe("none");
  });
  it("asks an iPhone to add Settle to the home screen first", () => {
    expect(pushState("key", { ...on, ios: true, supported: false })).toBe("iphone");
    expect(pushState("key", { ...on, ios: true, standalone: true })).toBe("on");
  });
  it("says blocked when the browser refuses", () => {
    expect(pushState("key", { ...on, permission: "denied" })).toBe("blocked");
  });
  it("is on only with permission and a subscription this session registered", () => {
    expect(pushState("key", on)).toBe("on");
    expect(pushState("key", { ...on, subscribedHere: false })).toBe("off");
    expect(pushState("key", { ...on, permission: "default" })).toBe("off");
  });
});

const KEY = Buffer.alloc(65, 4).toString("base64url");
const OTHER_KEY = Buffer.alloc(65, 5).toString("base64url");
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/x";
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const ADA = "a".repeat(43);
const BOB = "b".repeat(43);
const MARK = "settle.push";

interface Fake {
  /** The key the browser's subscription was made with; undefined for no subscription. */
  subscribedWith?: string | undefined;
  permission?: NotificationPermission;
  mark?: string;
  /** What GET /v1/notifications answers. */
  settings?: { pushKey?: string | null; pushOwner?: string | null; pushHere?: string[] };
  status?: number;
  postStatus?: number;
  deleteStatus?: number;
  /** Runs while the browser is subscribing. */
  during?: () => void;
  noStorage?: boolean;
}

function browser(f: Fake = {}) {
  const store = new Map<string, string>(f.mark ? [[MARK, f.mark]] : []);
  const unsubscribe = vi.fn(async () => {
    current = null;
    return true;
  });
  const made = (key: Uint8Array) => ({
    endpoint: ENDPOINT,
    options: { applicationServerKey: key.slice().buffer },
    toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: "p", auth: "a" } }),
    unsubscribe,
  });
  let current: ReturnType<typeof made> | null = f.subscribedWith ? made(new Uint8Array(Buffer.from(f.subscribedWith, "base64url"))) : null;
  const subscribe = vi.fn(async (o: { applicationServerKey: Uint8Array }) => {
    f.during?.();
    return (current = made(o.applicationServerKey));
  });
  const registration = { pushManager: { getSubscription: async () => current, subscribe } };
  const requestPermission = vi.fn(async () => "granted" as const);
  const notification = { permission: f.permission ?? "granted", requestPermission };
  vi.stubGlobal("navigator", {
    userAgent: "test",
    platform: "test",
    maxTouchPoints: 0,
    serviceWorker: { getRegistration: async () => registration, register: async () => registration, ready: Promise.resolve(registration) },
  });
  vi.stubGlobal("Notification", notification);
  vi.stubGlobal("window", { PushManager: {}, Notification: notification, matchMedia: () => ({ matches: false }), dispatchEvent: () => true });
  const refuse = () => {
    throw new DOMException("no", "SecurityError");
  };
  vi.stubGlobal(
    "localStorage",
    f.noStorage
      ? { getItem: refuse, setItem: refuse, removeItem: refuse }
      : { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
  );
  const calls: { method: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, body: init.body ? (JSON.parse(init.body as string) as unknown) : undefined });
    const status = (method === "POST" ? f.postStatus : method === "DELETE" ? f.deleteStatus : f.status) ?? 200;
    const body = status === 200 ? { pushKey: KEY, pushOwner: ADA, pushHere: [], ...f.settings } : { error: { code: "INTERNAL", message: "x" } };
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
  return { unsubscribe, subscribe, requestPermission, calls, posts: () => calls.filter((c) => c.method === "POST"), mark: () => store.get(MARK), store };
}
afterEach(() => void vi.unstubAllGlobals());

describe("a subscription made with another push key", () => {
  const settings = { pushKey: KEY, pushOwner: ADA, pushHere: [sha(ENDPOINT)] };
  it("is not on", async () => {
    browser({ subscribedWith: OTHER_KEY });
    expect(await readDevice(settings)).toBe("off");
    browser({ subscribedWith: KEY });
    expect(await readDevice(settings)).toBe("on");
  });
  it("is dropped when the app opens", async () => {
    const b = browser({ subscribedWith: OTHER_KEY, settings });
    await syncPush();
    expect(b.unsubscribe).toHaveBeenCalled();
  });
  it("is made again with the new key for the person who had it on", async () => {
    const b = browser({ subscribedWith: OTHER_KEY, mark: ADA, settings });
    await syncPush();
    expect(b.posts()).toHaveLength(1);
    expect(await readDevice(settings)).toBe("on");
  });
});

describe("syncPush", () => {
  it("unsubscribes a browser whose subscription this session did not register", async () => {
    const b = browser({ subscribedWith: KEY });
    await syncPush();
    expect(b.unsubscribe).toHaveBeenCalled();
    expect(b.posts()).toHaveLength(0);
  });
  it("keeps this session's own", async () => {
    const b = browser({ subscribedWith: KEY, settings: { pushHere: [sha(ENDPOINT)] } });
    await syncPush();
    expect(b.unsubscribe).not.toHaveBeenCalled();
    expect(b.posts()).toHaveLength(0);
  });
  it("changes nothing when it cannot tell", async () => {
    for (const f of [{ status: 500 }, { status: 401 }, { settings: { pushKey: null, pushOwner: null } }]) {
      const b = browser({ subscribedWith: KEY, mark: ADA, ...f });
      await syncPush();
      expect(b.unsubscribe).not.toHaveBeenCalled();
      expect(b.posts()).toHaveLength(0);
      expect(b.mark()).toBe(ADA);
    }
  });
  it("asks nothing of a browser that never turned push on", async () => {
    const b = browser();
    await syncPush();
    expect(b.calls).toHaveLength(0);
  });
  it("turns push on again for the same person, without asking", async () => {
    const b = browser({ mark: ADA });
    await syncPush();
    expect(b.posts()).toEqual([{ method: "POST", body: { endpoint: ENDPOINT, p256dh: "p", auth: "a", owner: ADA } }]);
    expect(b.requestPermission).not.toHaveBeenCalled();
    expect(b.mark()).toBe(ADA);
  });
  it("registers nothing for another person, and leaves the first person's choice", async () => {
    const b = browser({ mark: ADA, settings: { pushOwner: BOB } });
    await syncPush();
    expect(b.subscribe).not.toHaveBeenCalled();
    expect(b.posts()).toHaveLength(0);
    expect(b.mark()).toBe(ADA);
  });
  it("forgets the choice once permission is no longer granted", async () => {
    for (const permission of ["default", "denied"] as const) {
      const b = browser({ mark: ADA, permission });
      await syncPush();
      expect(b.mark()).toBeUndefined();
      expect(b.subscribe).not.toHaveBeenCalled();
    }
  });
  it("sends nothing when the choice is forgotten while it is subscribing", async () => {
    const b = browser({ mark: ADA, during: () => b.store.delete(MARK) });
    await syncPush();
    expect(b.posts()).toHaveLength(0);
    expect(b.unsubscribe).toHaveBeenCalled();
  });
  it("leaves the browser unsubscribed when the save fails", async () => {
    const b = browser({ mark: ADA, postStatus: 500 });
    await syncPush();
    expect(b.unsubscribe).toHaveBeenCalled();
  });
  it("stays off where the browser keeps nothing", async () => {
    const b = browser({ noStorage: true });
    await syncPush();
    expect(b.subscribe).not.toHaveBeenCalled();
  });
});

describe("the choice kept in the browser", () => {
  it("is kept once push is turned on", async () => {
    const b = browser();
    await turnOnPush(KEY, ADA);
    expect(b.mark()).toBe(ADA);
    expect(b.posts()[0]?.body).toMatchObject({ owner: ADA });
  });
  it("turns nothing on when it is no longer wanted by the time permission is given", async () => {
    const b = browser();
    await turnOnPush(KEY, ADA, () => false);
    expect(b.requestPermission).toHaveBeenCalled();
    expect(b.subscribe).not.toHaveBeenCalled();
    expect(b.posts()).toHaveLength(0);
    expect(b.mark()).toBeUndefined();
  });
  it("is taken back when it stops being wanted while it is being saved", async () => {
    const b = browser();
    await turnOnPush(KEY, ADA, () => b.posts().length === 0);
    expect(b.calls.map((c) => c.method)).toEqual(["POST", "DELETE"]);
    expect(b.unsubscribe).toHaveBeenCalled();
    expect(b.mark()).toBeUndefined();
  });
  it("is not kept when turning on fails", async () => {
    const b = browser({ postStatus: 500 });
    await expect(turnOnPush(KEY, ADA)).rejects.toThrow();
    expect(b.mark()).toBeUndefined();
  });
  it("is forgotten once switched off", async () => {
    for (const f of [{ subscribedWith: KEY }, {}]) {
      const b = browser({ mark: ADA, ...f });
      await turnOffPush();
      expect(b.mark()).toBeUndefined();
    }
  });
});

describe("a switch-off that did not finish", () => {
  const here = { pushHere: [sha(ENDPOINT)] };
  it("is kept before the wait for the lock, and the next sync finishes it", async () => {
    const b = browser({ mark: ADA, subscribedWith: KEY, settings: here });
    withLocks().mockImplementation(() => new Promise(() => {})); // the tab is closed while it waits
    void turnOffPush();
    const kept = b.mark();
    expect(kept).toBeDefined();
    expect(kept).not.toBe(ADA);

    const next = browser({ mark: kept!, subscribedWith: KEY, settings: here });
    await syncPush();
    expect(next.calls.map((c) => c.method)).toEqual(["DELETE"]);
    expect(next.unsubscribe).toHaveBeenCalled();
    expect(next.mark()).toBeUndefined();
  });
  it("is tried again by each sync until the API has been told", async () => {
    const b = browser({ mark: ADA, subscribedWith: KEY, deleteStatus: 500, settings: here });
    await expect(turnOffPush()).rejects.toThrow();
    await syncPush();
    expect(b.calls.map((c) => c.method)).toEqual(["DELETE", "DELETE"]);
    expect(b.unsubscribe).not.toHaveBeenCalled();
    expect(b.mark()).toBe("off");
  });
  it("is over once the person turns it on again", async () => {
    const b = browser({ mark: "off", subscribedWith: KEY });
    await turnOnPush(KEY, ADA);
    expect(b.mark()).toBe(ADA);
    expect(b.calls.map((c) => c.method)).toEqual(["POST"]);
  });
  it("wins over a turning on in another tab that was already under way", async () => {
    const b = browser({ during: () => b.store.set(MARK, "off") });
    await turnOnPush(KEY, ADA);
    expect(b.calls.map((c) => c.method)).toEqual(["POST", "DELETE"]);
    expect(b.unsubscribe).toHaveBeenCalled();
    expect(b.mark()).toBeUndefined();
  });
});

describe("said no while it was being saved, and the API cannot be told", () => {
  it("still unsubscribes the browser and tells the page", async () => {
    const b = browser({ deleteStatus: 500 });
    const told = vi.fn(() => true);
    (window as unknown as { dispatchEvent: () => boolean }).dispatchEvent = told;
    await turnOnPush(KEY, ADA, () => b.posts().length === 0);
    expect(b.calls.map((c) => c.method)).toEqual(["POST", "DELETE"]);
    expect(b.unsubscribe).toHaveBeenCalled();
    expect(told).toHaveBeenCalled();
    expect(b.mark()).toBeUndefined();
  });
});

/** `navigator.locks` for one name: one holder at a time, in the order asked. */
function withLocks() {
  let last: Promise<unknown> = Promise.resolve();
  const request = vi.fn((_name: string, work: () => Promise<unknown>) => {
    const run = last.then(work);
    last = run.catch(() => {});
    return run;
  });
  (navigator as unknown as { locks: unknown }).locks = { request };
  return request;
}

describe("on, off and sync take one lock", () => {
  it("a switch off pressed while the app is turning push back on waits, and ends off", async () => {
    let off: Promise<void> | undefined;
    const b = browser({ mark: ADA, during: () => void (off ??= turnOffPush()) });
    const request = withLocks();
    await syncPush();
    await off;
    expect(b.mark()).toBeUndefined();
    expect(b.unsubscribe).toHaveBeenCalled();
    expect(new Set(request.mock.calls.map((c) => c[0]))).toEqual(new Set(["settle.push"]));
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("turning on asks the browser's question on the press, before any wait for the lock", async () => {
    const b = browser();
    const request = withLocks();
    let free = () => {};
    const held = request("settle.push", () => new Promise<void>((r) => (free = r)));
    const on = turnOnPush(KEY, ADA);
    expect(b.requestPermission).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 10));
    expect(b.subscribe).not.toHaveBeenCalled();
    free();
    await Promise.all([held, on]);
    expect(b.mark()).toBe(ADA);
  });
});

describe("what the pages say", () => {
  const BASE = "Your account doesn't have an email yet, so nothing is emailed to you. Some security notices still come by text message.";
  it("promises requests only when they are on", () => {
    expect(noEmailText("off", true, true)).toBe(`${BASE} Turn on notifications below to hear about money and requests.`);
    expect(noEmailText("off", true, false)).toBe(`${BASE} Turn on notifications below to hear about money.`);
    expect(noEmailText("on", true, true)).toBe(`${BASE} Money and requests reach this device as notifications.`);
    expect(noEmailText("on", true, false)).toBe(`${BASE} Money notifications reach this device.`);
    expect(noEmailText("blocked", true, true)).toBe(BASE);
  });
  it("names this device on the settings row only when push is on here", () => {
    expect(notifyMeta("on")).toBe("Email and this device");
    for (const state of ["off", "blocked", "iphone", "none"] as const) expect(notifyMeta(state)).toBe("Email");
  });
});
