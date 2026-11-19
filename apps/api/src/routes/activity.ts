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
        kind: i.kind,
        serial: i.serial,
        amount: i.amount.toString(),
        // A cash-out leaves the balance: shown with a minus sign (U+2212).
        display: i.kind === "cash_out" ? `\u2212${formatUsd(i.amount)}` : formatUsd(i.amount),
        payerName: i.payerName,
        label: i.label,
        createdAt: i.createdAt.toISOString(),
      })),
    });
  });

  return app;
}
