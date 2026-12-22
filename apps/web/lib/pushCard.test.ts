import { afterEach, describe, expect, it, vi } from "vitest";
import type { Device } from "./push";
import { cardDismissed, dismissCard, pushOffer } from "./pushCard";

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

/** A document that keeps cookies as name=value, and remembers what was written. */
function cookies() {
  const jar = new Map<string, string>();
  const written: string[] = [];
  vi.stubGlobal("document", {
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(line: string) {
      written.push(line);
      const [name, value] = (line.split(";")[0] as string).split("=") as [string, string];
      jar.set(name, value);
    },
  });
  return written;
}
afterEach(() => void vi.unstubAllGlobals());

describe("Not now", () => {
  it("is kept in a cookie that says nothing about who pressed it", () => {
    const written = cookies();
    expect(cardDismissed()).toBe(false);
    dismissCard();
    expect(cardDismissed()).toBe(true);
    expect(written[0]).toBe("settle_push_card=no; path=/; max-age=34560000; samesite=lax");
  });
  it("is renewed each time it is read, so it does not run out", () => {
    const written = cookies();
    dismissCard();
    cardDismissed();
    expect(written).toHaveLength(2);
  });
});
