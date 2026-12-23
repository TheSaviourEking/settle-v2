import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const ORIGIN = "https://app.example.test";
const source = readFileSync(resolve(__dirname, "../public/sw.js"), "utf8");

/** Runs sw.js against a stand-in for the worker's global scope. */
function worker(windows: { url: string; focus: () => Promise<unknown> }[] = []) {
  const handlers: Record<string, (e: unknown) => void> = {};
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (name: string, fn: (e: unknown) => void) => void (handlers[name] = fn),
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(), matchAll: vi.fn(async () => windows), openWindow: vi.fn<(url: string) => Promise<null>>(async () => null) },
    registration: { showNotification: vi.fn<(title: string, options: Record<string, unknown>) => Promise<void>>(async () => undefined) },
  };
  vm.runInNewContext(source, { self, URL });
  const fire = async (name: string, event: Record<string, unknown>) => {
    let waited: Promise<unknown> | undefined;
    handlers[name]?.({ ...event, waitUntil: (p: Promise<unknown>) => void (waited = p) });
    await waited;
  };
  return { self, handlers, fire };
}

const push = (message: unknown) => ({ data: { json: () => message } });
const click = (url: unknown) => ({ notification: { close: vi.fn(), data: { url } } });

describe("sw.js", () => {
  it("shows what it was sent", async () => {
    const w = worker();
    await w.fire("push", push({ title: "You got paid", body: "Open Settle.", url: `${ORIGIN}/r/STL-1`, tag: "paid-1" }));
    expect(w.self.registration.showNotification).toHaveBeenCalledWith("You got paid", expect.objectContaining({ body: "Open Settle.", tag: "paid-1", icon: "/icon-192.png" }));
  });

  it.each([
    [`${ORIGIN}/activity/STL-1`, `${ORIGIN}/activity/STL-1`],
    ["/requests", `${ORIGIN}/requests`],
    ["https://evil.example/x", `${ORIGIN}/home`],
    ["//evil.example/x", `${ORIGIN}/home`],
    ["javascript:alert(1)", `${ORIGIN}/home`],
    [`${ORIGIN}.evil.example/x`, `${ORIGIN}/home`],
    [undefined, `${ORIGIN}/home`],
  ])("opens only its own origin: %s", async (url, opened) => {
    const w = worker();
    await w.fire("notificationclick", click(url));
    expect(w.self.clients.openWindow).toHaveBeenCalledWith(opened);
  });

  it("brings forward a window already on that page, and leaves other windows as they are", async () => {
    const there = { url: `${ORIGIN}/requests`, focus: vi.fn(async () => undefined) };
    const elsewhere = { url: `${ORIGIN}/send`, focus: vi.fn(async () => undefined) };
    const w = worker([elsewhere, there]);
    await w.fire("notificationclick", click("/requests"));
    expect(there.focus).toHaveBeenCalled();
    expect(elsewhere.focus).not.toHaveBeenCalled();
    expect(w.self.clients.openWindow).not.toHaveBeenCalled();
  });

  it("keeps no offline copy of anything", () => {
    expect(Object.keys(worker().handlers).sort()).toEqual(["activate", "install", "notificationclick", "push"]);
    expect(source).not.toMatch(/\bcaches\b|importScripts|fetch\(/);
  });
});
