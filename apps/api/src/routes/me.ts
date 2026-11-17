import { getMe } from "@settle/application";
import { formatUsd } from "@settle/contracts";
import { Hono } from "hono";
import { ApiError } from "../middleware/errors.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

export function meRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // The user id comes from the session and nowhere else.
  app.get("/me", requireSession(deps), async (c) => {
    const me = await getMe(deps, c.get("userId"));
    if (!me) throw new ApiError("UNAUTHENTICATED", "Sign in to continue");
    return c.json({
      username: me.username,
      displayName: me.displayName,
      tier: me.tier,
      walletStatus: me.walletStatus,
      balance: me.balance.toString(),
      display: formatUsd(me.balance),
    });
  });

  return app;
}
