import { ok, rejected, unknown, type Chain, type Outcome } from "@settle/contracts";
import type { AddressWatcher, Logger } from "@settle/ports";

const URL_ = "https://dashboard.alchemy.com/api/update-webhook-addresses";
const DEADLINE_MS = 10_000;

export type AlchemyWatcherOpts = {
  notifyToken: string;
  webhookId: string;
  fetch?: typeof globalThis.fetch;
  log: Logger;
  /** Test hook; production uses the 10 s deadline. */
  timeoutMs?: number;
};

/**
 * Adds addresses to the Alchemy address-activity webhook. Adding a watched address is a no-op
 * upstream, so retries are safe. Vendor response text is never forwarded or logged; neither is the token.
 */
export function createAlchemyWatcher(opts: AlchemyWatcherOpts): AddressWatcher {
  const doFetch = opts.fetch ?? globalThis.fetch;
  return {
    async watch(chain: Chain, addresses: string[]): Promise<Outcome<void>> {
      if (addresses.length === 0) return ok(undefined);
      const log = opts.log;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? DEADLINE_MS);
      let status: number;
      try {
        const res = await doFetch(URL_, {
          method: "PATCH",
          headers: { "X-Alchemy-Token": opts.notifyToken, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ webhook_id: opts.webhookId, addresses_to_add: addresses, addresses_to_remove: [] }),
          signal: ctl.signal,
        });
        status = res.status;
        void res.body?.cancel().catch(() => undefined);
      } catch (e) {
        log.warn("alchemy.watch", { chain, outcome: "unknown", errorName: e instanceof Error ? e.name : "unknown" });
        return unknown("alchemy watch request failed or timed out");
      } finally {
        clearTimeout(timer);
      }
      if (status >= 200 && status < 300) return ok(undefined);
      log.warn("alchemy.watch", { chain, status });
      if (status === 401 || status === 403) return rejected("PROVIDER_UNAVAILABLE", "indexer refused our credentials");
      if (status >= 400 && status < 500) return rejected("WATCH_REJECTED", "indexer refused the watch request");
      return unknown(`alchemy watch status ${status}`);
    },
  };
}
