import { createServer, type Server } from "node:http";
import type { Clock } from "@settle/ports";

/**
 * `payouts`: the payout poll; `transfers`: the transfer poll; `kyc`: the document poll; `sanctions`: the sanctions list
 * refresh; `monitors`: the ops monitors (BVN not-found spike); `recon`: the reconciliation loop; `statements`: the monthly
 * statement loop. All seven after `poll` are worker
 * health only (D16): the api's readyz does not require them.
 */
export type HealthLoop = "outbox" | "poll" | "payouts" | "transfers" | "kyc" | "sanctions" | "monitors" | "recon" | "statements";
export type HealthStatus = { ok: boolean; stale: HealthLoop[] };

export type HealthTracker = {
  /** Records that `loop` finished a pass. */
  tick(loop: HealthLoop): void;
  status(): HealthStatus;
};

/** A loop is stale when it has not ticked within `limitsMs[loop]` (3x its interval). Starting counts as a tick. */
export function createHealthTracker(clock: Clock, limitsMs: Record<HealthLoop, number>): HealthTracker {
  const start = clock.now().getTime();
  const last: Record<HealthLoop, number> = { outbox: start, poll: start, payouts: start, transfers: start, kyc: start, sanctions: start, monitors: start, recon: start, statements: start };
  return {
    tick(loop) {
      last[loop] = clock.now().getTime();
    },
    status() {
      const now = clock.now().getTime();
      const stale = (Object.keys(last) as HealthLoop[]).filter((l) => now - last[l] > limitsMs[l]);
      return { ok: stale.length === 0, stale };
    },
  };
}

/** `/healthz`: 200 `{ok:true}`, or 503 naming the stalled loops. Nothing else is served, and no versions or env are revealed. */
export function startHealthServer(tracker: HealthTracker, port: number, host = "0.0.0.0"): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url?.split("?")[0] !== "/healthz") {
      res.writeHead(404).end();
      return;
    }
    const s = tracker.status();
    res.writeHead(s.ok ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(s.ok ? { ok: true } : { ok: false, stale: s.stale }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
