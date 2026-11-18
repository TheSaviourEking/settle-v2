import type { Logger } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { createAlchemyWatcher } from "./index.js";

const TOKEN = "test-notify-token-not-real";
const WEBHOOK = "wh_test_123";
const ADDR = `0x${"ab".repeat(20)}`;

type Call = { url: string; init: RequestInit };
const lines: string[] = [];
const log: Logger = {
  info: (e, f) => void lines.push(JSON.stringify([e, f])),
  warn: (e, f) => void lines.push(JSON.stringify([e, f])),
  error: (e, f) => void lines.push(JSON.stringify([e, f])),
  child: () => log,
};
function watcher(respond: () => Response | Promise<Response>, calls: Call[] = []) {
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as unknown as typeof globalThis.fetch;
  return createAlchemyWatcher({ notifyToken: TOKEN, webhookId: WEBHOOK, fetch, log });
}

describe("createAlchemyWatcher", () => {
  it("PATCHes the update-webhook-addresses endpoint with the token header and the add list", async () => {
    const calls: Call[] = [];
    const r = await watcher(() => new Response("{}", { status: 200 }), calls).watch("base", [ADDR]);
    expect(r).toEqual({ kind: "ok", value: undefined });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://dashboard.alchemy.com/api/update-webhook-addresses");
    expect(calls[0]?.init.method).toBe("PATCH");
    expect((calls[0]?.init.headers as Record<string, string>)["X-Alchemy-Token"]).toBe(TOKEN);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      webhook_id: WEBHOOK,
      addresses_to_add: [ADDR],
      addresses_to_remove: [],
    });
  });

  it("5xx, network errors and timeouts are unknown", async () => {
    expect((await watcher(() => new Response("x", { status: 503 })).watch("base", [ADDR])).kind).toBe("unknown");
    expect((await watcher(() => Promise.reject(new Error("ECONNRESET"))).watch("base", [ADDR])).kind).toBe("unknown");
    const hang = (async (_u: string, init: RequestInit) =>
      new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as unknown as typeof fetch;
    const w = createAlchemyWatcher({ notifyToken: TOKEN, webhookId: WEBHOOK, fetch: hang, log, timeoutMs: 20 });
    expect((await w.watch("base", [ADDR])).kind).toBe("unknown");
  });

  it("401/403 are rejected PROVIDER_UNAVAILABLE; other 4xx are rejected with a scrubbed code", async () => {
    for (const status of [401, 403]) {
      const r = await watcher(() => new Response("secret vendor text", { status })).watch("base", [ADDR]);
      expect(r).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    }
    const r = await watcher(() => new Response("bad address 0xdeadbeef vendor", { status: 422 })).watch("base", [ADDR]);
    expect(r.kind).toBe("rejected");
    if (r.kind === "rejected") {
      expect(r.code).toBe("WATCH_REJECTED");
      expect(JSON.stringify(r)).not.toContain("vendor");
    }
  });

  it("never logs the token or vendor text", async () => {
    await watcher(() => new Response("vendor-body", { status: 500 })).watch("base", [ADDR]);
    await watcher(() => new Response("vendor-body", { status: 401 })).watch("base", [ADDR]);
    expect(lines.join("\n")).not.toContain(TOKEN);
    expect(lines.join("\n")).not.toContain("vendor-body");
  });

  it("429 and 408 are unknown (transient), not rejected", async () => {
    for (const status of [429, 408]) {
      expect((await watcher(() => new Response("slow down", { status })).watch("base", [ADDR])).kind, String(status)).toBe("unknown");
    }
  });

  it("refuses every chain but base without a request: the one webhook id serves Base only", async () => {
    for (const chain of ["ethereum", "bsc", "solana"] as const) {
      const calls: Call[] = [];
      const r = await watcher(() => new Response("{}", { status: 200 }), calls).watch(chain, [ADDR]);
      expect(r, chain).toMatchObject({ kind: "rejected", code: "WATCH_UNSUPPORTED_CHAIN" });
      expect(calls).toHaveLength(0);
    }
  });

  it("an empty address list is a no-op that makes no request", async () => {
    const calls: Call[] = [];
    expect((await watcher(() => new Response("{}"), calls).watch("base", [])).kind).toBe("ok");
    expect(calls).toHaveLength(0);
  });
});
