import { ok, rejected, unknown, type Outcome } from "@settle/contracts";
import type { Logger } from "@settle/ports";

export const DEADLINE_MS = 10_000;

/**
 * POSTs JSON and maps the status to an outcome. Vendor message text never crosses the port.
 * 2xx ok; 401/403 PROVIDER_UNAVAILABLE (credentials or account: let the router fall back);
 * 5xx, timeout and network errors unknown; any other 4xx NOTIFY_REJECTED.
 */
export async function postJson(o: {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  fetch: typeof fetch;
  timeoutMs: number;
  log: Logger;
  event: string;
}): Promise<Outcome<void>> {
  let res: Response;
  try {
    res = await o.fetch(o.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...o.headers },
      body: JSON.stringify(o.body),
      signal: AbortSignal.timeout(o.timeoutMs),
    });
  } catch (e) {
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    o.log.warn(o.event, { outcome: timeout ? "timeout" : "network" });
    return unknown(timeout ? "timeout" : "network error");
  }
  try {
    await res.body?.cancel();
  } catch {
    /* the status is all we use */
  }
  o.log.info(o.event, { status: res.status });
  if (res.status >= 200 && res.status < 300) return ok(undefined);
  if (res.status === 401 || res.status === 403) return rejected("PROVIDER_UNAVAILABLE", `sender refused our credentials (${res.status})`);
  // 429 is deliberately transient (unknown), so the router can fall back to the other sender.
  if (res.status >= 500 || res.status === 429) return unknown(`status ${res.status}`);
  return rejected("NOTIFY_REJECTED", `sender rejected the message (${res.status})`);
}
