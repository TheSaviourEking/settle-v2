import { afterEach, describe, expect, it, vi } from "vitest";
import type { Device } from "./push";
import { answerFor, pushOffer, rememberAnswer } from "./pushCard";

const fresh: Device = { supported: true, ios: false, standalone: false, permission: "default", subscribedHere: false };
const set = { pushKey: "key", pushHere: [], pushOwner: "owner" };

describe("pushOffer", () => {
  it("offers push where it can work and nothing has been decided", () => {
    expect(pushOffer(fresh, false, set)).toBe("yes");
  });
  it("is open until the server has said whether push is set up", () => {
    expect(pushOffer(fresh, false, undefined)).toBe("maybe");
  });
  it("is never offered without a server key, or with nobody to register it for", () => {
    expect(pushOffer(fresh, false, { ...set, pushKey: null })).toBe("no");
    expect(pushOffer(fresh, false, { ...set, pushOwner: null })).toBe("no");
    expect(pushOffer(fresh, false, { pushKey: "key", pushHere: [] })).toBe("no");
  });
  it.each<[string, Partial<Device>]>([
    ["permission is already granted", { permission: "granted" }],
    ["push is already on", { permission: "granted", subscribedHere: true }],
    ["notifications are blocked", { permission: "denied" }],
    ["the browser has no push", { supported: false }],
    ["it is an iPhone browser tab", { ios: true }],
  ])("is never offered when %s, with no need to ask the server", (_, change) => {
    expect(pushOffer({ ...fresh, ...change }, false, undefined)).toBe("no");
    expect(pushOffer({ ...fresh, ...change }, false, set)).toBe("no");
  });
  it("is offered in the app on an iPhone's home screen", () => {
    expect(pushOffer({ ...fresh, ios: true, standalone: true }, false, set)).toBe("yes");
  });
  it("is never offered again after Not now", () => {
    expect(pushOffer(fresh, true, set)).toBe("no");
  });
});

describe("the last answer about push", () => {
  it("is kept for the person it was given to, and nobody else", () => {
    rememberAnswer("ada", set);
    expect(answerFor("ada")).toEqual(set);
    expect(answerFor("bob")).toBeUndefined();
    expect(answerFor(undefined)).toBeUndefined();
    rememberAnswer("bob", { ...set, pushOwner: "b" });
    expect(answerFor("ada")).toBeUndefined();
  });
});

/** A browser with these cookies, whose requests answer as given. Script writes to the cookies are recorded. */
function browser(cookie = "", answer: () => Promise<Response> = async () => new Response(null, { status: 204 })) {
  const written: string[] = [];
  vi.stubGlobal("document", {
    get cookie() {
      return cookie;
    },
    set cookie(line: string) {
      written.push(line);
    },
  });
  const request = vi.fn(answer);
  vi.stubGlobal("fetch", request);
  return { written, request };
}
/** The module as a tab that has just opened has it. */
const freshTab = async () => (vi.resetModules(), await import("./pushCard"));
afterEach(() => void vi.unstubAllGlobals());

describe("Not now", () => {
  it("asks the server to remember it, and writes no cookie from the page", async () => {
    const b = browser();
    const tab = await freshTab();
    expect(tab.cardDismissed()).toBe(false);
    tab.dismissCard();
    expect(b.request).toHaveBeenCalledWith("/settings/push-card", { method: "POST", keepalive: true });
    expect(tab.cardDismissed()).toBe(true);
    expect(b.written).toEqual([]);
  });
  it("is read from the cookie the server set, without rewriting it", async () => {
    const b = browser("settle_theme=dark; settle_push_card=no");
    const tab = await freshTab();
    expect(tab.cardDismissed()).toBe(true);
    expect(b.written).toEqual([]);
    expect(b.request).not.toHaveBeenCalled();
  });
  it("holds for this visit when the server cannot be told", async () => {
    browser("", async () => {
      throw new TypeError("offline");
    });
    const tab = await freshTab();
    tab.dismissCard();
    await Promise.resolve();
    expect(tab.cardDismissed()).toBe(true);
  });
});
