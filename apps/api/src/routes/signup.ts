import { signUp, usernameAvailable } from "@settle/application";
import { SignupBody } from "@settle/contracts";
import { Hono } from "hono";
import { parseJson, unwrap } from "../middleware/errors.js";
import { ipOf, limitByIp, RATE } from "../middleware/rateLimit.js";
import { deviceOf, dropReplacedPush, originIfPresent, setDeviceCookie, setSessionCookie, wantsBodyToken } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";
import { userAgentOf } from "./auth.js";

export function signupRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/signup", originIfPresent(deps.env.webOrigin), limitByIp(deps, RATE.signup), async (c) => {
    const bodyToken = wantsBodyToken(c);
    const body = await parseJson(c, SignupBody);
    const device = deviceOf(c, deps.random, deps.env.webOrigin);
    const r = unwrap(
      await signUp(
        { uow: deps.uow, clock: deps.clock, random: deps.random, banks: deps.banks },
        { ...body, ip: ipOf(c, deps), userAgent: userAgentOf(c.req.header("user-agent")), device },
      ),
    );
    // Like verify: the session and nothing else. No client needs, or may hold, a user id.
    if (bodyToken) return c.json({ kind: "session" as const, token: r.token });
    await dropReplacedPush(c, deps);
    setSessionCookie(c, r.token);
    setDeviceCookie(c, device, deps.env.webOrigin);
    return c.json({ kind: "session" as const });
  });

  app.get("/username/:u/available", limitByIp(deps, RATE.publicRead), async (c) => c.json({ available: await usernameAvailable(deps, c.req.param("u")) }));

  return app;
}
