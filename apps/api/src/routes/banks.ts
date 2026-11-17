import { ResolveBankBody } from "@settle/contracts";
import { Hono } from "hono";
import { ApiError, parseJson, unwrap } from "../middleware/errors.js";
import { limitByIp, RATE } from "../middleware/rateLimit.js";
import { originIfPresent, sessionOrTicket } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

export function bankRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // The directory changes rarely: one upstream call per TTL, shared by every caller.
  const TTL_MS = 10 * 60_000;
  let cached: { at: number; banks: Array<{ code: string; name: string }> } | undefined;
  app.get("/banks", async (c) => {
    const now = deps.clock.now().getTime();
    if (!cached || now - cached.at >= TTL_MS || now < cached.at) cached = { at: now, banks: unwrap(await deps.banks.banks()) };
    return c.json({ banks: cached.banks });
  });

  // Each lookup costs money and names an account holder: only for a signed-in user or someone
  // holding a live signup ticket, and still limited per IP.
  app.post("/banks/resolve", originIfPresent(deps.env.webOrigin), sessionOrTicket(deps), limitByIp(deps, RATE.bankResolve), async (c) => {
    const body = await parseJson(c, ResolveBankBody);
    if (!/^\d{3,6}$/.test(body.bankCode)) throw new ApiError("VALIDATION", "Invalid bank code");
    if (!/^\d{10}$/.test(body.accountNumber)) throw new ApiError("VALIDATION", "Account number must be 10 digits");
    const r = unwrap(await deps.banks.resolveAccount(body));
    return c.json({ accountName: r.accountName });
  });

  return app;
}
