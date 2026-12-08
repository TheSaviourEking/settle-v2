import { closeLink, createLink, listLinks } from "@settle/application";
import { CreateLinkBody, formatUsd, usd } from "@settle/contracts";
import type { PaymentLink } from "@settle/ports";
import { Hono } from "hono";
import { parseJson, unwrap } from "../middleware/errors.js";
import { consumeUserRate, limitByUser, RATE } from "../middleware/rateLimit.js";
import { requireSession } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

const toJson = (l: PaymentLink) => ({
  id: l.id,
  slug: l.slug,
  amount: l.amount === null ? null : l.amount.toString(),
  display: l.amount === null ? null : formatUsd(l.amount),
  note: l.note,
  expiresAt: l.expiresAt ? l.expiresAt.toISOString() : null,
  status: l.status,
});

/** Every handler takes the owner from the session. A userId in the body, query or path is never read. */
export function linkRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const session = requireSession(deps);

  app.post("/links", session, limitByUser(deps, RATE.links), async (c) => {
    const body = await parseJson(c, CreateLinkBody);
    // A request looks a username up, so it spends the same per-user budget as GET /people/:username.
    if (body.requestFrom !== undefined) await consumeUserRate(deps, c.get("userId"), RATE.people);
    const r = unwrap(
      await createLink(deps, c.get("userId"), {
        ...(body.amount !== undefined ? { amount: usd(BigInt(body.amount)) } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(body.expiresAt !== undefined ? { expiresAt: new Date(body.expiresAt) } : {}),
        // A username, never a user id (the body is strict).
        ...(body.requestFrom !== undefined ? { requestFrom: body.requestFrom } : {}),
      }),
    );
    return c.json({ id: r.linkId, slug: r.slug });
  });

  app.get("/links", session, async (c) => c.json({ links: (await listLinks(deps, c.get("userId"))).map(toJson) }));

  app.post("/links/:id/close", session, async (c) => {
    unwrap(await closeLink(deps, c.get("userId"), c.req.param("id")));
    return c.json({ status: "closed" as const });
  });

  return app;
}
