import { Hono } from "hono";
import type { AppDeps, AppEnv } from "../types.js";

/** A heartbeat older than this (or missing) means the worker loop is stalled. */
export const HEARTBEAT_MAX_AGE_MS = 120_000;
export const READY_TIMEOUT_MS = 2_000;
const BACKSTOP_MS = 500;
/**
 * Only the outbox gates readiness. `poll` beats only when every chain scan succeeds, so a chain RPC
 * outage would otherwise pull a healthy API out of rotation; the worker's own /healthz reports it.
 */
const REQUIRED = ["outbox"] as const;

/** Rejects after `ms`. The timer is cleared either way, so it never holds the process open. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e instanceof Error ? e : new Error("failed"))),
    );
  });
}

/**
 * Probes for the orchestrator. Deliberately outside rate limiting, and the bodies carry nothing but
 * `ok` and the names of stale parts: no versions, no environment.
 */
export function healthRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // Liveness: the process answers. No database call.
  app.get("/healthz", (c) => c.json({ ok: true }));

  app.get("/readyz", async (c) => {
    try {
      const budget = deps.readyTimeoutMs ?? READY_TIMEOUT_MS;
      // Postgres cancels the work at `budget` (freeing the pooled connection); the race is only a backstop.
      const beats = await within(
        deps.uow.run(async (r) => {
          await r.ops.limitTime(budget);
          await r.ops.ping();
          return r.ops.heartbeats();
        }),
        budget + BACKSTOP_MS,
      );
      const now = deps.clock.now().getTime();
      const stale = REQUIRED.filter((name) => {
        const at = beats[name];
        return !at || now - at.getTime() > HEARTBEAT_MAX_AGE_MS;
      });
      if (stale.length > 0) return c.json({ ok: false, stale }, 503);
      return c.json({ ok: true });
    } catch (e) {
      deps.logger?.warn("api.readyz", { outcome: "db_unreachable", errorName: e instanceof Error ? e.name : "Error" });
      return c.json({ ok: false, stale: ["db"] }, 503);
    }
  });

  return app;
}
