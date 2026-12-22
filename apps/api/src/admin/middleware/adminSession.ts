import { resolveAdmin } from "@settle/application";
import { can, NEEDS_SUDO, type AdminPermission } from "@settle/contracts";
import { randomUUID } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { ApiError } from "../../middleware/errors.js";
import type { AdminAppEnv, AdminDeps } from "../types.js";

/** Host-only (no Domain), Secure, Path=/: the `__Host-` prefix makes the browser enforce all three. */
export const ADMIN_COOKIE = "__Host-settle_admin";
/** 12 hours, the session's absolute life (D15). */
export const ADMIN_COOKIE_MAX_AGE_S = 43_200;
const cookieOpts = { httpOnly: true, secure: true, sameSite: "Strict", path: "/" } as const;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function setAdminCookie(c: Context, token: string): void {
  setCookie(c, ADMIN_COOKIE, token, { ...cookieOpts, maxAge: ADMIN_COOKIE_MAX_AGE_S });
}

export function clearAdminCookie(c: Context): void {
  deleteCookie(c, ADMIN_COOKIE, cookieOpts);
}

const forbidden = (): ApiError => new ApiError("ADMIN_FORBIDDEN", "You cannot do that.");

/** True when a state-changing request came from the console itself: `x-settle-admin: 1` and Origin = ADMIN_ORIGIN. */
const fromConsole = (c: Context, deps: Pick<AdminDeps, "env">): boolean =>
  c.req.header("x-settle-admin") === "1" && c.req.header("origin") === deps.env.adminOrigin;

/**
 * CSRF for every state-changing request, signed in or not: the console's header and its exact Origin, else
 * ADMIN_FORBIDDEN. A browser never sends a custom header cross-site without a preflight, which admin-api (no CORS)
 * never answers.
 */
export const adminOrigin =
  (deps: Pick<AdminDeps, "env">): MiddlewareHandler<AdminAppEnv> =>
  async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method) && !fromConsole(c, deps)) throw forbidden();
    await next();
  };

/**
 * The only way a console request gets an identity: the `__Host-settle_admin` cookie, resolved by `resolveAdmin`
 * (status, role and the signing passkey re-read every time). Sets `admin` with a new `requestId`. The CSRF check runs
 * first, so a forged request never touches the session's idle clock.
 */
export const requireAdmin = (deps: Pick<AdminDeps, "env" | "uow" | "clock">): MiddlewareHandler<AdminAppEnv> => {
  const csrf = adminOrigin(deps);
  return (c, next) =>
    csrf(c, async () => {
      const token = getCookie(c, ADMIN_COOKIE);
      const actor = token ? await resolveAdmin(deps, token, deps.clock.now()) : null;
      if (!actor) throw new ApiError("ADMIN_SESSION_EXPIRED", "Your session ended. Sign in again.");
      c.set("admin", { ...actor, requestId: randomUUID() });
      await next();
    });
};

/** After `requireAdmin`: the role may do `p` (D16), else ADMIN_FORBIDDEN naming the permission. */
export const requirePerm =
  (p: AdminPermission): MiddlewareHandler<AdminAppEnv> =>
  async (c, next) => {
    if (!can(c.get("admin").role, p)) throw new ApiError("ADMIN_FORBIDDEN", "Your role can't do that.", undefined, { permission: p });
    await next();
  };

/** After `requireAdmin`: a passkey check in the last 5 minutes (D15), else ADMIN_SUDO_REQUIRED. Same edge as the use cases. */
export const requireSudo =
  (deps: Pick<AdminDeps, "clock">): MiddlewareHandler<AdminAppEnv> =>
  async (c, next) => {
    if (deps.clock.now().getTime() >= c.get("admin").sudoUntil.getTime()) {
      throw new ApiError("ADMIN_SUDO_REQUIRED", "Confirm it's you with your passkey, then try again.");
    }
    await next();
  };

/**
 * Every console write's gate, in order: a session (CSRF first), the role holding `p` (D16), and a passkey check in
 * the last 5 minutes when `p` needs one (`NEEDS_SUDO`, D15: every write but a note and an escalation).
 */
export const requireWrite = (deps: Pick<AdminDeps, "env" | "uow" | "clock">, p: AdminPermission): MiddlewareHandler<AdminAppEnv> => {
  const signedIn = requireAdmin(deps);
  const perm = requirePerm(p);
  const sudo = requireSudo(deps);
  return async (c, next) => {
    await signedIn(c, async () => {
      await perm(c, async () => {
        if (NEEDS_SUDO.has(p)) await sudo(c, next);
        else await next();
      });
    });
  };
};
