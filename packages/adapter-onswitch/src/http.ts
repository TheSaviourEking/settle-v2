import { ok, rejected, unknown, type Outcome } from "@settle/contracts";
import type { Clock } from "@settle/ports";
import { z } from "zod";

export interface Logger {
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
}
export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export interface HttpConfig {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  clock?: Clock;
  /** Injectable so tests can advance a fake clock instead of waiting. */
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  logger?: Logger;
}

export const DEADLINE_MS = 10_000;
export const RATE_PER_SECOND = 5;

const envelope = z.object({
  success: z.boolean().optional(),
  message: z.string().optional(),
  data: z.unknown().optional(),
});

export interface RequestOptions<T> {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  /** Validates `data` of the success envelope. A mismatch is `unknown`: we cannot tell what happened. */
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  /** Code used when the provider definitively says no. */
  rejectCode?: string;
  /** Deliver JSON numbers as their source text, so amounts never pass through a float. */
  numbersAsStrings?: boolean;
  /**
   * For a call where a wrong "no" would release money that may have moved: only a 4xx carrying the
   * refusal envelope (`success: false`) is `rejected`. A 2xx with `success: false`, a 4xx whose body is
   * not that envelope, and a 401/403 (our credentials, no verdict on the request) are all `unknown`.
   */
  strictRefusal?: boolean;
  /**
   * For a read where only specific HTTP statuses are a verdict: any other refusal (another 4xx, or a
   * 2xx with `success: false`) is `unknown`.
   */
  rejectOnlyStatuses?: readonly number[];
}

export interface Http {
  request<T>(o: RequestOptions<T>): Promise<Outcome<T>>;
}

/** In-process token bucket: `RATE_PER_SECOND` tokens, refilled continuously, per adapter instance. */
function createLimiter(clock: Clock, sleep: (ms: number) => Promise<void>): () => Promise<void> {
  let tokens = RATE_PER_SECOND;
  let last = clock.now().getTime();
  return async function acquire() {
    for (;;) {
      const now = clock.now().getTime();
      tokens = Math.min(RATE_PER_SECOND, tokens + ((now - last) * RATE_PER_SECOND) / 1000);
      last = now;
      if (tokens >= 1) {
        tokens -= 1;
        return;
      }
      await sleep(Math.max(1, Math.ceil(((1 - tokens) * 1000) / RATE_PER_SECOND)));
    }
  };
}

function parseJson(text: string, asStrings: boolean): unknown {
  if (!asStrings) return JSON.parse(text);
  return JSON.parse(text, (_k, v, ctx?: { source?: string }) =>
    typeof v === "number" && ctx?.source !== undefined ? ctx.source : v,
  );
}

export function createHttp(cfg: HttpConfig): Http {
  const fetchFn = cfg.fetch ?? fetch;
  const clock = cfg.clock ?? { now: () => new Date() };
  const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = cfg.timeoutMs ?? DEADLINE_MS;
  const log = cfg.logger ?? silentLogger;
  const acquire = createLimiter(clock, sleep);
  const base = cfg.baseUrl.replace(/\/+$/, "");

  const scrubMessage = (m: string): string => m.split(cfg.apiKey).join("[redacted]").slice(0, 200);

  return {
    async request<T>(o: RequestOptions<T>): Promise<Outcome<T>> {
      let code = o.rejectCode ?? "PROVIDER_REJECTED";
      const url = new URL(base + o.path);
      for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, v);
      await acquire();
      // Logs carry method, path and outcome only: never headers, bodies or response text.
      const meta = { method: o.method, path: o.path };
      let res: Response;
      let text: string;
      try {
        const signal = AbortSignal.timeout(timeoutMs);
        res = await fetchFn(url.href, {
          method: o.method,
          headers: {
            "x-service-key": cfg.apiKey,
            accept: "application/json",
            ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
          redirect: "error",
          signal,
        });
        text = await res.text();
      } catch (e) {
        const name = e instanceof Error ? e.name : "Error";
        log.warn("onswitch.transport_failure", { ...meta, error: name });
        return unknown(`${o.method} ${o.path}: transport failure (${name})`);
      }

      const status = res.status;
      log.info("onswitch.response", { ...meta, status });
      if (status === 401 || status === 403) {
        // Our credentials are wrong: a provider fault, never a verdict about the account being looked up.
        code = "PROVIDER_REJECTED";
        log.error("onswitch.auth_failure", { ...meta, status });
      }
      if (status >= 500 || status === 429 || status === 408) return unknown(`${o.method} ${o.path}: HTTP ${status}`);
      const strict = o.strictRefusal === true;
      const only = o.rejectOnlyStatuses;
      if (only && status >= 400 && !only.includes(status)) return unknown(`${o.method} ${o.path}: HTTP ${status}`);
      if (strict && (status === 401 || status === 403)) return unknown(`${o.method} ${o.path}: HTTP ${status}, credentials refused`);

      let parsed: unknown;
      try {
        parsed = parseJson(text, o.numbersAsStrings === true);
      } catch {
        return status >= 400 && !strict
          ? rejected(code, `HTTP ${status}`)
          : unknown(`${o.method} ${o.path}: response is not JSON`);
      }
      const env = envelope.safeParse(parsed);
      if (!env.success) {
        return status >= 400 && !strict ? rejected(code, `HTTP ${status}`) : unknown(`${o.method} ${o.path}: malformed envelope`);
      }
      if (strict && (status >= 400 ? env.data.success !== false : env.data.success === false)) {
        return unknown(`${o.method} ${o.path}: HTTP ${status} without a definitive refusal`);
      }
      if (only && status < 400 && env.data.success === false) return unknown(`${o.method} ${o.path}: 2xx without a verdict`);
      if (status >= 400 || env.data.success === false) {
        return rejected(code, scrubMessage(env.data.message ?? `HTTP ${status}`));
      }
      if (status < 200 || status >= 300) return unknown(`${o.method} ${o.path}: unexpected HTTP ${status}`);
      const data = o.schema.safeParse(env.data.data);
      if (!data.success) return unknown(`${o.method} ${o.path}: response did not match the expected shape`);
      return ok(data.data);
    },
  };
}
