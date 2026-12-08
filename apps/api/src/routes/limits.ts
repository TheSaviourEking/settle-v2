import { limitsView } from "@settle/application";
import { Hono } from "hono";
import { unwrap } from "../middleware/errors.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/** Settings > Limits (`LimitsView`): amounts in micro-USD strings, as the use case answers them. */
export function limitRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get("/limits", requireSession(deps), async (c) => c.json(unwrap(await limitsView(deps, c.get("userId")))));
  return app;
}
