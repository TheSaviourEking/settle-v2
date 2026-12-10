import { dismissRequest, listRequests } from "@settle/application";
import { formatUsd } from "@settle/contracts";
import { Hono } from "hono";
import { unwrap } from "../middleware/errors.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/** Requests the person made, and requests made of them. The owner comes from the session; a request is created through `POST /links`. */
export function requestRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const session = requireSession(deps);

  app.get("/requests", session, async (c) => {
    const r = await listRequests(deps, c.get("userId"));
    return c.json({
      sent: r.sent.map((x) => ({
        id: x.id,
        slug: x.slug,
        amount: x.amount.toString(),
        display: formatUsd(x.amount),
        note: x.note,
        expiresAt: x.expiresAt ? x.expiresAt.toISOString() : null,
        status: x.status,
        requestedFrom: x.requestedFrom,
        paidAt: x.paidAt ? x.paidAt.toISOString() : null,
      })),
      forYou: r.forYou.map((x) => ({
        id: x.id,
        from: x.from,
        amount: x.amount.toString(),
        display: formatUsd(x.amount),
        note: x.note,
        expiresAt: x.expiresAt ? x.expiresAt.toISOString() : null,
      })),
    });
  });

  app.post("/requests/:id/dismiss", session, async (c) => {
    unwrap(await dismissRequest(deps, c.get("userId"), c.req.param("id")));
    return c.json({ dismissed: true as const });
  });

  return app;
}
