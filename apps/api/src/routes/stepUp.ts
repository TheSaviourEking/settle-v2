import { requestStepUp } from "@settle/application";
import { StepUpCodeBody } from "@settle/contracts";
import { Hono } from "hono";
import { parseJson, unwrap } from "../middleware/errors.js";
import { limitByIp, RATE } from "../middleware/rateLimit.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/** The code is sent to the signed-in account's own contact. The body names no recipient and no user. */
export function stepUpRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/step-up/code", requireSession(deps), limitByIp(deps, RATE.stepUp), async (c) => {
    const body = await parseJson(c, StepUpCodeBody);
    unwrap(await requestStepUp(deps, { userId: c.get("userId"), purpose: body.purpose, subjectId: body.subjectId }));
    return c.json({ sent: true as const });
  });

  return app;
}
