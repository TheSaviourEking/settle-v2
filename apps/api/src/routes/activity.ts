import { listActivity } from "@settle/application";
import { ActivityQuery, formatUsd } from "@settle/contracts";
import { Hono } from "hono";
import { parseWith } from "../middleware/errors.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

export function activityRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/activity", requireSession(deps), async (c) => {
    const q = parseWith(ActivityQuery, c.req.query());
    const after = q.after_at !== undefined && q.after_serial !== undefined ? { at: new Date(q.after_at), serial: q.after_serial } : undefined;
    const items = await listActivity(deps, c.get("userId"), after, q.limit);
    return c.json({
      items: items.map((i) => ({
        serial: i.serial,
        amount: i.amount.toString(),
        display: formatUsd(i.amount),
        payerName: i.payerName,
        createdAt: i.createdAt.toISOString(),
      })),
    });
  });

  return app;
}
