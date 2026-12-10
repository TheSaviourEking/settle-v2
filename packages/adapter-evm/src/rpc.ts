import { ok, unknown, type Outcome } from "@settle/contracts";

export const DEFAULT_TIMEOUT_MS = 10_000;

export interface RpcClient {
  /** Never throws. Any transport, HTTP, JSON-RPC or shape failure is `unknown`. */
  call(method: string, params: unknown[]): Promise<Outcome<unknown>>;
  /**
   * One HTTP POST carrying every call. Never throws. A transport, HTTP or whole-response shape failure
   * is `unknown`; a per-item JSON-RPC error (or an item the node left out) is `{ ok: false }`.
   * Results come back in the order of `calls`.
   */
  batch(calls: Array<{ method: string; params: unknown[] }>): Promise<Outcome<Array<{ ok: true; result: unknown } | { ok: false }>>>;
}

/** Evidence deliberately omits the URL: RPC endpoints often embed API keys. */
export function createRpcClient(url: string, fetchFn: typeof fetch, timeoutMs: number): RpcClient {
  let nextId = 1;
  return {
    async call(method, params) {
      const id = nextId++;
      let res: Response;
      try {
        res = await fetchFn(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const name = e instanceof Error ? e.name : "Error";
        return unknown(`${method}: transport failure (${name})`);
      }
      if (!res.ok) return unknown(`${method}: HTTP ${res.status}`);
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return unknown(`${method}: response is not JSON`);
      }
      if (typeof body !== "object" || body === null) return unknown(`${method}: malformed response`);
      const b = body as { result?: unknown; error?: unknown };
      if (b.error !== undefined && b.error !== null) {
        const code = (b.error as { code?: unknown }).code;
        return unknown(`${method}: JSON-RPC error ${typeof code === "number" ? code : "?"}`);
      }
      if (!("result" in b)) return unknown(`${method}: response has no result`);
      return ok(b.result);
    },

    async batch(calls) {
      if (calls.length === 0) return ok([]);
      const ids = calls.map(() => nextId++);
      let res: Response;
      try {
        res = await fetchFn(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(calls.map((c, i) => ({ jsonrpc: "2.0", id: ids[i], method: c.method, params: c.params }))),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const name = e instanceof Error ? e.name : "Error";
        return unknown(`batch: transport failure (${name})`);
      }
      if (!res.ok) return unknown(`batch: HTTP ${res.status}`);
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return unknown("batch: response is not JSON");
      }
      if (!Array.isArray(body)) return unknown("batch: response is not an array");
      const byId = new Map<number, { ok: true; result: unknown }>();
      for (const item of body as unknown[]) {
        if (typeof item !== "object" || item === null) continue;
        const it = item as { id?: unknown; result?: unknown; error?: unknown };
        if (typeof it.id !== "number" || (it.error !== undefined && it.error !== null) || !("result" in it)) continue;
        byId.set(it.id, { ok: true, result: it.result });
      }
      return ok(ids.map((id) => byId.get(id) ?? { ok: false as const }));
    },
  };
}
