import { describe, expect, it } from "vitest";
import { createRpcClient } from "./rpc.js";

const json = (body: unknown, status = 200): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("rpc batch", () => {
  it("rpc batch sends one request and maps a per-item error to not ok", async () => {
    const bodies: unknown[] = [];
    const fetchFn: typeof fetch = async (_u, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const sent = bodies[0] as Array<{ id: number }>;
      // Answered out of order on purpose: results are matched by id.
      return json([
        { jsonrpc: "2.0", id: sent[2]?.id, result: "0x3" },
        { jsonrpc: "2.0", id: sent[1]?.id, error: { code: -32000, message: "execution reverted" } },
        { jsonrpc: "2.0", id: sent[0]?.id, result: "0x1" },
      ]);
    };
    const rpc = createRpcClient("https://rpc.test", fetchFn, 1000);
    const r = await rpc.batch([
      { method: "eth_call", params: [1] },
      { method: "eth_call", params: [2] },
      { method: "eth_call", params: [3] },
    ]);
    expect(bodies).toHaveLength(1);
    expect(Array.isArray(bodies[0])).toBe(true);
    expect(r).toEqual({ kind: "ok", value: [{ ok: true, result: "0x1" }, { ok: false }, { ok: true, result: "0x3" }] });
  });

  it("an item the node left out is not ok", async () => {
    const fetchFn: typeof fetch = async (_u, init) => {
      const sent = JSON.parse(String(init?.body)) as Array<{ id: number }>;
      return json([{ jsonrpc: "2.0", id: sent[0]?.id, result: "0x1" }]);
    };
    const r = await createRpcClient("https://rpc.test", fetchFn, 1000).batch([
      { method: "m", params: [] },
      { method: "m", params: [] },
    ]);
    expect(r).toEqual({ kind: "ok", value: [{ ok: true, result: "0x1" }, { ok: false }] });
  });

  it("rpc batch transport failure is unknown", async () => {
    const down: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect((await createRpcClient("https://rpc.test", down, 1000).batch([{ method: "m", params: [] }])).kind).toBe("unknown");
    const http: typeof fetch = async () => json("boom", 502);
    expect((await createRpcClient("https://rpc.test", http, 1000).batch([{ method: "m", params: [] }])).kind).toBe("unknown");
    const shape: typeof fetch = async () => json({ jsonrpc: "2.0", id: 1, result: "0x1" });
    expect((await createRpcClient("https://rpc.test", shape, 1000).batch([{ method: "m", params: [] }])).kind).toBe("unknown");
  });

  it("an empty batch makes no request", async () => {
    let calls = 0;
    const f: typeof fetch = async () => {
      calls++;
      return json([]);
    };
    expect(await createRpcClient("https://rpc.test", f, 1000).batch([])).toEqual({ kind: "ok", value: [] });
    expect(calls).toBe(0);
  });
});
