import { requestCode, revokeSession, verifyCode, type Contact } from "@settle/application";
import { RequestCodeBody, VerifyCodeBody } from "@settle/contracts";
import { Hono } from "hono";
import { ApiError, parseJson, unwrap } from "../middleware/errors.js";
import { ipOf } from "../middleware/rateLimit.js";
import { clearSessionCookie, deviceOf, dropReplacedPush, originIfPresent, requireSession, setDeviceCookie, setSessionCookie, wantsBodyToken } from "../middleware/session.js";
import type { AppDeps, AppEnv } from "../types.js";

/** Email if it has an @, otherwise a phone number: the use case validates either strictly. */
export const toContact = (s: string): Contact => ({ kind: s.includes("@") ? "email" : "phone", value: s });

export const userAgentOf = (ua: string | undefined): string => (ua ?? "").slice(0, 200);

export function authRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const origin = originIfPresent(deps.env.webOrigin);

  app.post("/auth/code", origin, async (c) => {
    const body = await parseJson(c, RequestCodeBody);
    unwrap(await requestCode(deps, { contact: toContact(body.contact), ip: ipOf(c, deps) }));
    return c.json({ sent: true as const });
  });

  app.post("/auth/verify", origin, async (c) => {
    const bodyToken = wantsBodyToken(c);
    const body = await parseJson(c, VerifyCodeBody);
    const device = deviceOf(c, deps.random, deps.env.webOrigin);
    const r = unwrap(
      await verifyCode(deps, {
        contact: toContact(body.contact),
        code: body.code,
        ip: ipOf(c, deps),
        userAgent: userAgentOf(c.req.header("user-agent")),
        device,
      }),
    );
    if (r.kind === "signup") return c.json({ kind: "signup" as const, ticket: r.ticket });
    if (bodyToken) return c.json({ kind: "session" as const, token: r.token });
    await dropReplacedPush(c, deps);
    setSessionCookie(c, r.token);
    setDeviceCookie(c, device, deps.env.webOrigin);
    return c.json({ kind: "session" as const });
  });

  // Revokes the session that made this request, and only that one.
  app.post("/auth/signout", requireSession(deps), async (c) => {
    const sessionId = c.get("sessionId");
    if (!sessionId) throw new ApiError("UNAUTHENTICATED", "Sign in to continue");
    await revokeSession(deps, sessionId);
    clearSessionCookie(c);
    // Signing out on purpose: the browser forgets what it kept, so push is not turned on again at the next sign-in.
    c.header("clear-site-data", '"storage"');
    return c.json({ signedOut: true as const });
  });

  return app;
}
