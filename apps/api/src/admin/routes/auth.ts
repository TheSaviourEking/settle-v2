import { finishJoin, finishSignIn, finishSudo, meOf, signOut, startJoin, startSignIn, startSudo, type AdminAuthDeps } from "@settle/application";
import { Hono } from "hono";
import { z } from "zod";
import { ApiError, parseJson, unwrap } from "../../middleware/errors.js";
import { limitByIp, RATE } from "../../middleware/rateLimit.js";
import { logOf } from "../../log.js";
import { adminOrigin, clearAdminCookie, requireAdmin, setAdminCookie } from "../middleware/adminSession.js";
import type { AdminAppEnv, AdminDeps } from "../types.js";

const Finish = z.object({ challengeId: z.string().uuid(), response: z.unknown() });
/** The invite token travels in the body only, never in a URL a log or a proxy could keep. */
const Token = z.object({ token: z.string().min(1).max(256) });

const authDeps = (deps: AdminDeps): AdminAuthDeps => ({
  uow: deps.uow,
  clock: deps.clock,
  random: deps.random,
  passkeys: deps.passkeys,
  log: logOf(deps),
  rp: { id: deps.env.adminRpId, origin: deps.env.adminOrigin },
});

const userAgentOf = (ua: string | undefined): string => (ua ?? "").slice(0, 500);

/**
 * Sign-in, sign-out, the caller, sudo and joining. The unauthenticated routes (sign-in and join) are limited per IP and
 * CSRF-checked; nothing here puts a token, challenge or key in a path.
 */
export function authRoutes(deps: AdminDeps): Hono<AdminAppEnv> {
  const app = new Hono<AdminAppEnv>();
  const a = authDeps(deps);
  const csrf = adminOrigin(deps);
  const signinLimit = limitByIp(deps, RATE.adminSignin);
  const joinLimit = limitByIp(deps, RATE.adminJoin);
  const signedIn = requireAdmin(deps);

  app.post("/auth/options", csrf, signinLimit, async (c) => c.json(await startSignIn(a)));

  app.post("/auth/verify", csrf, signinLimit, async (c) => {
    const body = await parseJson(c, Finish);
    const done = unwrap(await finishSignIn(a, { challengeId: body.challengeId, response: body.response, userAgent: userAgentOf(c.req.header("user-agent")) }));
    setAdminCookie(c, done.token);
    return c.json({ admin: done.admin });
  });

  app.post("/auth/signout", signedIn, async (c) => {
    await signOut(deps, c.get("admin"));
    clearAdminCookie(c);
    return c.json({ signedOut: true as const });
  });

  app.get("/me", signedIn, async (c) => {
    const caller = c.get("admin");
    const row = await deps.uow.run((r) => r.admin.adminById(caller.adminId));
    if (!row) throw new ApiError("ADMIN_SESSION_EXPIRED", "Your session ended. Sign in again.");
    return c.json(meOf(row, caller.sudoUntil));
  });

  app.post("/sudo/options", signedIn, async (c) => c.json(await startSudo(a, c.get("admin"))));

  app.post("/sudo/verify", signedIn, async (c) => {
    const body = await parseJson(c, Finish);
    const done = unwrap(await finishSudo(a, c.get("admin"), { challengeId: body.challengeId, response: body.response }));
    return c.json({ sudoUntil: done.sudoUntil.toISOString() });
  });

  // Opens the invite (who invited them, as what) and starts registering their passkey, in one call.
  app.post("/join/options", csrf, joinLimit, async (c) => {
    const { token } = await parseJson(c, Token);
    return c.json(unwrap(await startJoin(a, token)));
  });

  app.post("/join/verify", csrf, joinLimit, async (c) => {
    const body = await parseJson(c, Finish.merge(Token));
    const done = unwrap(await finishJoin(a, { token: body.token, challengeId: body.challengeId, response: body.response, userAgent: userAgentOf(c.req.header("user-agent")) }));
    setAdminCookie(c, done.token);
    return c.json({ admin: done.admin });
  });

  return app;
}
