import type { Logger } from "@settle/ports";

/** Every call's deadline (the adapters' convention). The vendor documents none. */
export const DEADLINE_MS = 10_000;
/**
 * The production host. The sandbox host answers mock data with its own keys, so it is not configurable from the
 * environment: a sandbox answer must never raise a real tier. Tests inject `fetch` instead.
 */
export const BASE_URL = "https://api.dojah.io";

export type HttpConfig = {
  /** The secret key, sent raw in `Authorization` (no `Bearer`). Never logged. */
  apiKey: string;
  /** Sent in `AppId`. */
  appId: string;
  /** Tests only. */
  baseUrl?: string;
  /** Defaults to the global fetch, read at call time. */
  fetch?: typeof fetch;
  timeoutMs?: number;
  log?: Logger;
};

/**
 * What one call came to. `answer.json` is the parsed body when the content type is JSON and the body parses,
 * else `undefined` (an HTML 404 from a wrong path, an empty body). Nothing else of the body is kept.
 */
export type CallResult = { kind: "answer"; status: number; json: unknown } | { kind: "failed"; reason: "timeout" | "network" };

export type Request = {
  /** A name for logs: `nin`, `bvn_validate`, `document_analysis`, `photo_id`, `aml_screening`. */
  op: string;
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
};

export type Http = {
  call(r: Request): Promise<CallResult>;
  /** Logs an answer the adapter did not recognise: its status and top-level key names, never a value. */
  unrecognised(op: string, status: number, json: unknown): void;
};

const silent: Logger = { info() {}, warn() {}, error() {}, child: () => silent };

/** Internal category of a non-200 answer, for logs only. A 404 that is not JSON is a wrong path (an HTML page). */
function category(status: number, json: unknown): string {
  if ((status >= 300 && status < 400) || (status === 404 && json === undefined)) return "route";
  if (status === 401 || status === 403) return "config";
  if (status === 402) return "funding";
  if (status === 429) return "throttled";
  if (status === 408 || status === 424 || status >= 500) return "upstream";
  return "answered";
}

const isJsonType = (contentType: string | null): boolean => /\bjson\b/i.test(contentType ?? "");

/**
 * The vendor's HTTP client. Every call:
 *  - carries `Authorization` (the raw key) and `AppId`, and JSON for a POST;
 *  - has its own deadline (default 10 s), which holds even if the HTTP client ignores the abort signal;
 *  - never follows a redirect (`redirect: "manual"`): a wrong path or method answers 302, which callers read as
 *    no answer;
 *  - logs the operation, the status, the vendor's `uuid` request id and a category. Never a header, a query
 *    string, a body or the vendor's text: they carry the key, ID numbers, names and photos.
 */
export function createHttp(c: HttpConfig): Http {
  const base = (c.baseUrl ?? BASE_URL).replace(/\/+$/, "");
  const timeoutMs = c.timeoutMs ?? DEADLINE_MS;
  const log = c.log ?? silent;
  const http = (): typeof fetch => c.fetch ?? globalThis.fetch;

  return {
    async call(r) {
      const url = new URL(base + r.path);
      for (const [k, v] of Object.entries(r.query ?? {})) url.searchParams.set(k, v);
      const signal = AbortSignal.timeout(timeoutMs);
      const headers: Record<string, string> = { authorization: c.apiKey, appid: c.appId, accept: "application/json" };
      if (r.body !== undefined) headers["content-type"] = "application/json";
      const work = async (): Promise<{ status: number; json: unknown; requestId: string | null }> => {
        const res = await http()(url.href, {
          method: r.method,
          headers,
          ...(r.body !== undefined ? { body: JSON.stringify(r.body) } : {}),
          redirect: "manual",
          signal,
        });
        const text = await res.text();
        let json: unknown;
        if (isJsonType(res.headers.get("content-type"))) {
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
        }
        return { status: res.status, json, requestId: res.headers.get("uuid") };
      };
      try {
        const a = await untilAborted(work(), signal);
        const fields = { op: r.op, status: a.status, requestId: a.requestId, json: a.json !== undefined };
        if (a.status === 200) log.info("kyc.vendor", fields);
        else log.warn("kyc.vendor", { ...fields, category: category(a.status, a.json) });
        return { kind: "answer", status: a.status, json: a.json };
      } catch (e) {
        // The error itself is never logged: its message could carry the URL, and with it an ID number.
        const reason = signal.aborted ? "timeout" : "network";
        log.warn("kyc.vendor", { op: r.op, outcome: reason, errorName: e instanceof Error ? e.name : "Error" });
        return { kind: "failed", reason };
      }
    },
    unrecognised(op, status, json) {
      const keys = objectOf(json) ? Object.keys(json as object) : [];
      log.warn("kyc.vendor_unrecognised", { op, status, type: Array.isArray(json) ? "array" : json === null ? "null" : typeof json, keys });
    },
  };
}

/** Settles with `work`, or rejects as soon as `signal` aborts, even if `work` ignores the signal. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => {});
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/** `v` as a plain JSON object, or null (arrays, null and scalars are not). */
export function objectOf(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
