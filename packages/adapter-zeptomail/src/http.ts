import { ok, rejected, unknown, type Outcome } from "@settle/contracts";
import { neverConnected, type Logger } from "@settle/ports";

export const DEADLINE_MS = 10_000;

/**
 * POSTs JSON and maps the status to an outcome. Vendor message text never crosses the port.
 * 2xx ok; 401/403 (credentials or account), 429 and a connection that was never made PROVIDER_UNAVAILABLE: it was
 * definitely not sent, so the router tries the other sender and the caller may try again;
 * 5xx, timeout and any other network error unknown; any other 4xx NOTIFY_REJECTED.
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
    if (neverConnected(e)) {
      o.log.warn(o.event, { outcome: "not_connected" });
      return rejected("PROVIDER_UNAVAILABLE", "sender could not be reached");
    }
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
  if (res.status === 429) return rejected("PROVIDER_UNAVAILABLE", "sender is rate limited (429)");
  if (res.status >= 500) return unknown(`status ${res.status}`);
  return rejected("NOTIFY_REJECTED", `sender rejected the message (${res.status})`);
}
