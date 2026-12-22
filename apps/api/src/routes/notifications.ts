import {
  getNotificationPrefs,
  hasEmailContact,
  pushDevicesHere,
  removePushSubscription,
  savePushSubscription,
  setNotificationPrefs,
  type NotificationPrefs,
} from "@settle/application";
import { NotificationPrefsBody, PushRemoveBody, PushSubscriptionBody } from "@settle/contracts";
import { Hono, type Context } from "hono";
import { createHmac } from "node:crypto";
import { ApiError, parseJson } from "../middleware/errors.js";
import { limitByUser, RATE } from "../middleware/rateLimit.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/** Settings > Notifications. The user id comes from the session and nowhere else. */
export function notificationRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /**
   * What a browser keeps to know the same person again: tied to them by the server's secret, and telling nothing
   * about them.
   */
  const ownerOf = (userId: string): string | null =>
    deps.env.webPush ? createHmac("sha256", deps.pepper).update(`push-owner:${userId}`).digest("base64url") : null;

  /**
   * The switches, whether there is an email for them to apply to, the key a browser subscribes with (null when push
   * is not set up), this session's devices, by the hash of their address, and the person's mark.
   */
  const answer = async (c: Context<AppEnv>, prefs?: NotificationPrefs) => {
    const userId = c.get("userId");
    return c.json({
      ...(prefs ?? (await getNotificationPrefs(deps, userId))),
      hasEmail: await hasEmailContact(deps, userId),
      pushKey: deps.env.webPush?.publicKey ?? null,
      pushHere: await pushDevicesHere(deps, c.get("sessionId")),
      pushOwner: ownerOf(userId),
    });
  };

  app.get("/notifications", requireSession(deps), (c) => answer(c));

  app.patch("/notifications", requireSession(deps), limitByUser(deps, RATE.notifications), async (c) => {
    const body = await parseJson(c, NotificationPrefsBody);
    // Only the switches that were sent: an absent one is left as it is.
    const change = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) as Partial<NotificationPrefs>;
    return answer(c, await setNotificationPrefs(deps, c.get("userId"), change));
  });

  // A browser's push subscription belongs to the session that registered it: no session, no push.
  app.post("/notifications/push", requireSession(deps), limitByUser(deps, RATE.notifications), async (c) => {
    const { owner, ...body } = await parseJson(c, PushSubscriptionBody);
    const userId = c.get("userId");
    const saved =
      deps.env.webPush !== undefined &&
      owner === ownerOf(userId) &&
      (await savePushSubscription(deps, userId, c.get("sessionId"), body));
    if (!saved) throw new ApiError("VALIDATION", "Notifications could not be turned on for this device");
    return answer(c);
  });

  app.delete("/notifications/push", requireSession(deps), limitByUser(deps, RATE.notifications), async (c) => {
    const body = await parseJson(c, PushRemoveBody);
    await removePushSubscription(deps, c.get("userId"), body.endpoint);
    return answer(c);
  });

  return app;
}
