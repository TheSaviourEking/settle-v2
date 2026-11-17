import { getReceipt } from "@settle/application";
import { formatUsd } from "@settle/contracts";
import { Hono } from "hono";
import { limitByIp, RATE } from "../middleware/rateLimit.js";
import { ApiError } from "../middleware/errors.js";
import type { AppDeps, AppEnv } from "../types.js";

export function receiptRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // Public by design: the serial is the capability. getReceipt returns only the public fields.
  // Rate-limited per IP so serials cannot be enumerated quickly.
  app.get("/receipts/:serial", limitByIp(deps, RATE.receipts), async (c) => {
    const r = await getReceipt(deps, c.req.param("serial"));
    if (!r) throw new ApiError("NOT_FOUND", "Receipt not found");
    return c.json({
      serial: r.serial,
      amount: r.amount.toString(),
      display: formatUsd(r.amount),
      payerName: r.payerName,
      recipient: { username: r.recipient.username, displayName: r.recipient.displayName },
      createdAt: r.createdAt.toISOString(),
    });
  });

  return app;
}
