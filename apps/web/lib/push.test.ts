import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dropStaleSubscription, pushState, type Device } from "./push";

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

describe("dropStaleSubscription", () => {
  const ENDPOINT = "https://fcm.googleapis.com/fcm/send/x";
  const sha = createHash("sha256").update(ENDPOINT).digest("hex");

  function browser(answer: { status: number; body: unknown }, subscribed = true) {
    const unsubscribe = vi.fn(async () => true);
    const subscription = subscribed ? { endpoint: ENDPOINT, unsubscribe } : null;
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }) } });
    const fetch = vi.fn(async () => new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    return { unsubscribe, fetch };
  }
  afterEach(() => void vi.unstubAllGlobals());

  it("unsubscribes a browser whose subscription this session did not register", async () => {
    const b = browser({ status: 200, body: { pushKey: "key", pushHere: [] } });
    await dropStaleSubscription();
    expect(b.unsubscribe).toHaveBeenCalled();
  });
  it("keeps this session's own", async () => {
    const b = browser({ status: 200, body: { pushKey: "key", pushHere: [sha] } });
    await dropStaleSubscription();
    expect(b.unsubscribe).not.toHaveBeenCalled();
  });
  it("does nothing when it cannot tell", async () => {
    for (const answer of [{ status: 500, body: {} }, { status: 401, body: { error: { code: "UNAUTHENTICATED", message: "x" } } }, { status: 200, body: { pushKey: null, pushHere: [] } }]) {
      const b = browser(answer);
      await dropStaleSubscription();
      expect(b.unsubscribe).not.toHaveBeenCalled();
    }
  });
  it("asks nothing of a browser that never subscribed", async () => {
    const b = browser({ status: 200, body: {} }, false);
    await dropStaleSubscription();
    expect(b.fetch).not.toHaveBeenCalled();
  });
});
