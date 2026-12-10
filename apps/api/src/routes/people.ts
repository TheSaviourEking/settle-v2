import { findRecipient, recentRecipients } from "@settle/application";
import { Hono } from "hono";
import { unwrap } from "../middleware/errors.js";
import { limitByUser, RATE } from "../middleware/rateLimit.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/**
 * Who a username is, before sending: the name and the verified-bank mark only. Never an id, a wallet address or a
 * bank. The lookup is limited per user (it says whether a username exists). The owner comes from the session.
 */
export function peopleRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const session = requireSession(deps);

  // Registered before `/people/:username`, so "recent" is never read as a username.
  app.get("/people/recent", session, async (c) => {
    const people = await recentRecipients(deps, c.get("userId"));
    return c.json({ people: people.map((p) => ({ username: p.username, displayName: p.displayName, lastSentAt: p.lastSentAt.toISOString() })) });
  });

  app.get("/people/:username", session, limitByUser(deps, RATE.people), async (c) => {
    const p = unwrap(await findRecipient(deps, c.get("userId"), c.req.param("username")));
    return c.json({ username: p.username, displayName: p.displayName, verifiedBank: p.verifiedBank });
  });

  return app;
}
