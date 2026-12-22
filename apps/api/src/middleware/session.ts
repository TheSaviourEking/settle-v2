import { dropPushOfSession, isDeviceToken, newDeviceToken, resolveSession } from "@settle/application";
import type { RandomSource } from "@settle/ports";
import { createHash } from "node:crypto";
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

/** Names the browser, so a sign-in from one the account has not used is announced. It proves nothing and opens nothing. */
export const DEVICE_MAX_AGE_S = 365 * 24 * 60 * 60;

/**
 * `__Host-` on https, so no other host on the domain can set it; plain on http localhost, where the prefix is refused.
 * Only the setup's own name is read.
 */
const deviceCookie = (webOrigin: string): string => (webOrigin.startsWith("https:") ? "__Host-settle_device" : "settle_device");

/** This browser's value, or a fresh one when it has none we made. Set it only once a sign-in has succeeded. */
export function deviceOf(c: Context, random: RandomSource, webOrigin: string): string {
  const held = getCookie(c, deviceCookie(webOrigin));
  return isDeviceToken(held) ? held : newDeviceToken(random);
}

/** Host-only on the app. Set again at each sign-in, so a browser in use keeps it. */
export function setDeviceCookie(c: Context, device: string, webOrigin: string): void {
  setCookie(c, deviceCookie(webOrigin), device, { ...cookieOpts, maxAge: DEVICE_MAX_AGE_S });
}

/**
 * Call before setting a new session cookie: the person it replaces stops getting notifications on this browser, so
 * theirs never reach whoever uses it next. A failure never blocks the sign-in; the web app also checks its own
 * subscription when it opens.
 */
export async function dropReplacedPush(c: Context, deps: Pick<AppDeps, "uow" | "clock" | "logger">): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return;
  try {
    const session = await resolveSession(deps, token);
    if (session) await dropPushOfSession(deps, session.sessionId);
  } catch (e) {
    deps.logger?.warn("push.drop_replaced", { errorName: e instanceof Error ? e.name : "unknown" });
  }
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, cookieOpts);
}

/** Native clients ask for the token in the body (they have no cookie jar and send it as a bearer). */
export function wantsBodyToken(c: Context): boolean {
  if (c.req.header("x-settle-client") !== "mobile") return false;
  // Native clients send no Origin. A browser (or anything claiming to be one) must not get the token in a body.
  if (c.req.header("origin") !== undefined) throw new ApiError("VALIDATION", "That request was not valid");
  return true;
}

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

const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");

/**
 * For unauthenticated-but-expected callers (someone mid sign-up): a valid session, or a live
 * signup ticket in `x-settle-ticket`, checked read-only (it is not consumed). Otherwise 401.
 */
export const sessionOrTicket = (deps: Pick<AppDeps, "uow" | "clock"> & { env: Pick<AppDeps["env"], "webOrigin"> }): MiddlewareHandler<AppEnv> => {
  const session = requireSession(deps);
  return async (c, next) => {
    const ticket = c.req.header("x-settle-ticket");
    if (ticket === undefined) return session(c, next);
    const live = ticket.length <= 256 && (await deps.uow.run((r) => r.accounts.ticketIsLive(sha256Hex(ticket), deps.clock.now())));
    if (!live) throw new ApiError("UNAUTHENTICATED", "Sign in to continue");
    await next();
  };
};
