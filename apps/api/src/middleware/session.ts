import { resolveSession } from "@settle/application";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppDeps, AppEnv } from "../types.js";
import { ApiError } from "./errors.js";

export const SESSION_COOKIE = "settle_session";
export const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;
const BEARER = /^Bearer ([A-Za-z0-9_-]{1,256})$/i;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const cookieOpts = { httpOnly: true, secure: true, sameSite: "Lax", path: "/" } as const;

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE, token, { ...cookieOpts, maxAge: SESSION_MAX_AGE_S });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, cookieOpts);
}

/** Native clients ask for the token in the body (they have no cookie jar and send it as a bearer). */
export const wantsBodyToken = (c: Context): boolean => c.req.header("x-settle-client") === "mobile";

/**
 * Public, unauthenticated POSTs: a browser always sends Origin on a cross-site POST, so a foreign
 * Origin is refused. Native clients and servers send none and pass.
 */
export const originIfPresent =
  (webOrigin: string): MiddlewareHandler =>
  async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== webOrigin) throw new ApiError("FORBIDDEN", "Origin not allowed");
    await next();
  };

/**
 * The only way a request gets an identity: the `settle_session` cookie or `Authorization: Bearer`,
 * resolved server-side by `resolveSession`. Sets `userId` and `sessionId`. Nothing downstream may
 * read a user id from the body, query or params.
 *
 * Cookie-authenticated state-changing requests must also carry `Origin` equal to WEB_ORIGIN
 * (CSRF). Bearer requests are exempt: a browser never attaches that header on its own.
 */
export const requireSession =
  (deps: Pick<AppDeps, "uow" | "clock"> & { env: Pick<AppDeps["env"], "webOrigin"> }): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    const header = c.req.header("authorization");
    let token: string | undefined;
    let kind: "cookie" | "bearer";
    if (header !== undefined) {
      // A present Authorization header is never second-guessed by falling back to the cookie.
      token = BEARER.exec(header)?.[1];
      kind = "bearer";
    } else {
      token = getCookie(c, SESSION_COOKIE);
      kind = "cookie";
    }
    const session = token ? await resolveSession(deps, token) : null;
    if (!session) throw new ApiError("UNAUTHENTICATED", "Sign in to continue");
    if (kind === "cookie" && !SAFE_METHODS.has(c.req.method) && c.req.header("origin") !== deps.env.webOrigin) {
      throw new ApiError("FORBIDDEN", "Origin not allowed");
    }
    c.set("userId", session.userId);
    c.set("sessionId", session.sessionId);
    c.set("authKind", kind);
    await next();
  };
