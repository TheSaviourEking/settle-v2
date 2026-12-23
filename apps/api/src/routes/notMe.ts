import { notMe, notMeDevice, notMeStatus } from "@settle/application";
import { NotMeBody, NotMeStatusQuery } from "@settle/contracts";
import { Hono } from "hono";
import { logOf } from "../log.js";
import { parseJson, parseWith, unwrap } from "../middleware/errors.js";
import { limitByIp, RATE } from "../middleware/rateLimit.js";
import { originIfPresent } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/**
 * "It wasn't me", from the contact-changed message. No session: the token is the authority. Neither route ever
 * answers a contact, masked or not (pre-flight C18), and the token is never logged (the access log has the route
 * pattern only).
 */
export function notMeRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // Read-only, for the page's first paint (pre-flight C17): live, used, or expired (an unknown token included).
  app.get("/not-me/status", limitByIp(deps, RATE.publicRead), async (c) => {
    const { t } = parseWith(NotMeStatusQuery, { t: c.req.query("t") });
    return c.json({ status: await notMeStatus(deps, t) });
  });

  // Undoes the change and freezes money out; `restored` says what was put back. A used, expired or unknown token is NOT_ME_USED (410) with `detail.state`.
  app.post("/not-me", originIfPresent(deps.env.webOrigin), limitByIp(deps, RATE.notMe), async (c) => {
    const body = await parseJson(c, NotMeBody);
    const { restored } = unwrap(await notMe({ ...deps, log: logOf(deps) }, { token: body.token }));
    return c.json({ frozen: true as const, restored });
  });

  // "It wasn't me" for one sign-in: every sign-in from that device, nothing frozen. Already out, or no link of ours, is NOT_ME_USED.
  app.post("/not-me/device", originIfPresent(deps.env.webOrigin), limitByIp(deps, RATE.notMe), async (c) => {
    const body = await parseJson(c, NotMeBody);
    unwrap(await notMeDevice({ ...deps, log: logOf(deps) }, { token: body.token }));
    return c.json({ signedOut: true as const });
  });

  return app;
}
