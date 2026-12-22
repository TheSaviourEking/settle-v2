import { getNotificationPrefs, hasEmailContact, setNotificationPrefs, type NotificationPrefs } from "@settle/application";
import { NotificationPrefsBody } from "@settle/contracts";
import { Hono } from "hono";
import { parseJson } from "../middleware/errors.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/** Settings > Notifications. The user id comes from the session and nowhere else. */
export function notificationRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /** The switches, and whether there is an email for them to apply to. */
  const answer = async (userId: string, prefs: NotificationPrefs) => ({ ...prefs, hasEmail: await hasEmailContact(deps, userId) });

  app.get("/notifications", requireSession(deps), async (c) => c.json(await answer(c.get("userId"), await getNotificationPrefs(deps, c.get("userId")))));

  app.patch("/notifications", requireSession(deps), async (c) => {
    const body = await parseJson(c, NotificationPrefsBody);
    // Only the switches that were sent: an absent one is left as it is.
    const change = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) as Partial<NotificationPrefs>;
    return c.json(await answer(c.get("userId"), await setNotificationPrefs(deps, c.get("userId"), change)));
  });

  return app;
}
