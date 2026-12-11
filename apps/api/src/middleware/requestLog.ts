import { newId } from "@settle/contracts";
import type { Logger } from "@settle/ports";
import type { MiddlewareHandler } from "hono";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Orchestrator probes (the api's, and admin-api's `/healthz`): the request id is still echoed, but they are not logged (noise). */
const PROBES = new Set(["/v1/healthz", "/v1/readyz", "/healthz"]);

/** The pattern that matched (`/v1/public/:username/intents`), never the raw path: no usernames, ids or tokens in the log. */
function routePattern(c: Parameters<MiddlewareHandler>[0]): string {
  const matched = c.req.matchedRoutes.filter((r) => r.method !== "ALL" || !r.path.endsWith("*"));
  const last = matched.at(-1);
  return last ? last.path : "unmatched";
}

/**
 * A request id (the incoming `x-request-id` if it is a UUID, else a new uuidv7) echoed on the
 * response, and one access-log line per request: method, route pattern, status, ms and the id.
 * Never the query string, headers or body. Used by the api and by admin-api: any app with a `requestId` variable.
 */
export function requestLog<E extends { Variables: { requestId: string } }>(logger: Logger): MiddlewareHandler<E> {
  return async (c, next) => {
    const incoming = c.req.header("x-request-id");
    const requestId = incoming !== undefined && UUID.test(incoming) ? incoming : newId();
    c.set("requestId", requestId);
    const started = performance.now();
    try {
      await next();
    } finally {
      c.header("x-request-id", requestId);
      if (!PROBES.has(c.req.path)) logger.info("http.request", {
        requestId,
        method: c.req.method,
        route: routePattern(c),
        status: c.res.status,
        ms: Math.round(performance.now() - started),
      });
    }
  };
}
