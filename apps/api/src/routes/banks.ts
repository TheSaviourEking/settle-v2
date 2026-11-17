import { ResolveBankBody } from "@settle/contracts";
import { Hono } from "hono";
import { ApiError, parseJson, unwrap } from "../middleware/errors.js";
import { limitByIp, RATE } from "../middleware/rateLimit.js";
import { originIfPresent } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

export function bankRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/banks", async (c) => c.json({ banks: unwrap(await deps.banks.banks()) }));

  // Each lookup costs money and names an account holder: unauthenticated, so strictly limited per IP.
  app.post("/banks/resolve", originIfPresent(deps.env.webOrigin), limitByIp(deps, RATE.bankResolve), async (c) => {
    const body = await parseJson(c, ResolveBankBody);
    if (!/^\d{3,6}$/.test(body.bankCode)) throw new ApiError("VALIDATION", "Invalid bank code");
    if (!/^\d{10}$/.test(body.accountNumber)) throw new ApiError("VALIDATION", "Account number must be 10 digits");
    const r = unwrap(await deps.banks.resolveAccount(body));
    return c.json({ accountName: r.accountName });
  });

  return app;
}
