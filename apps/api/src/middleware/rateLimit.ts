import type { Context, MiddlewareHandler } from "hono";
import type { Clock, UnitOfWork } from "@settle/ports";
import type { AppDeps } from "../types.js";
import { clientIp } from "./clientIp.js";
import { ApiError } from "./errors.js";

export type RateRule = { name: string; limit: number; windowMs: number };
export const RATE = {
  cashout: { name: "cashout", limit: 20, windowMs: 10 * 60_000 },
  bankResolve: { name: "banks_resolve", limit: 10, windowMs: 60_000 },
  intents: { name: "intents", limit: 20, windowMs: 60 * 60_000 },
  publicRead: { name: "public_read", limit: 60, windowMs: 60_000 },
  receipts: { name: "receipts", limit: 60, windowMs: 60_000 },
  stepUp: { name: "step_up", limit: 20, windowMs: 60 * 60_000 },
  /** Quotes, confirms and address checks that move money out to a person or a wallet. */
  send: { name: "send", limit: 20, windowMs: 10 * 60_000 },
  /** Username lookups, per user: a lookup says whether a username exists, so it is limited against enumeration. */
  people: { name: "people", limit: 30, windowMs: 60_000 },
  /** Creating links and requests, per user: a request notifies someone, so links are limited against spam. */
  links: { name: "links", limit: 30, windowMs: 60 * 60_000 },
  /** Notification switches and this browser's push, per user: each is a write, and one budget covers them all. */
  notifications: { name: "notifications", limit: 60, windowMs: 10 * 60_000 },
  signup: { name: "signup", limit: 10, windowMs: 60 * 60_000 },
  /** Starting an account recovery, per IP. The only place this limit lives (pre-flight C19). */
  recoveryStart: { name: "recovery_start", limit: 10, windowMs: 60 * 60_000 },
  /**
   * Routes that can make a paid identity call, per IP (D6): `route:kyc:ip:{ip}`, one bucket shared by
   * `POST /v1/verify/id`, `/v1/verify/document`, `/v1/recovery/identity` and `/v1/recovery/document`. Keyed on the
   * address alone, the same for every caller, so it says nothing about any account.
   */
  kyc: { name: "kyc", limit: 20, windowMs: 60 * 60_000 },
  /** "It wasn't me" presses, per IP: the token is unguessable, this only bounds noise. */
  notMe: { name: "not_me", limit: 20, windowMs: 60 * 60_000 },
  /**
   * admin-api's sign-in (`/v1/auth/options` and `/v1/auth/verify`), per IP: every start stores a challenge row, so an
   * unauthenticated caller is bounded.
   */
  adminSignin: { name: "admin_signin", limit: 20, windowMs: 15 * 60_000 },
  /** admin-api's join routes (`/v1/join/options` and `/v1/join/verify`), per IP, likewise. */
  adminJoin: { name: "admin_join", limit: 20, windowMs: 15 * 60_000 },
} as const satisfies Record<string, RateRule>;

/** The caller's normalised address (400 if there is none). Every IP-limited use case receives this. */
export const ipOf = (c: Context, deps: { env: Pick<AppDeps["env"], "trustProxy"> }): string => clientIp(c, deps.env.trustProxy);

/** What a per-IP limit needs: the api's and admin-api's deps alike. */
export type IpLimitDeps = { env: Pick<AppDeps["env"], "trustProxy">; uow: UnitOfWork; clock: Clock };

/**
 * Per-route, per-IP limit on the same `rate_events` table and advisory-lock path the identity
 * use cases use (`consumeRate`). Rejecting records nothing.
 */
/**
 * The words every route limit answers with: payer routes share them, so they stay neutral and say nothing about an
 * account, and they say what happened to the request (LOCKED: every failure says where things stand).
 */
export const RATE_LIMITED_MESSAGE = "Too many requests. Nothing was changed. Try again later.";

export const limitByIp =
  (deps: IpLimitDeps, rule: RateRule): MiddlewareHandler =>
  async (c, next) => {
    const ip = ipOf(c, deps);
    const allowed = await deps.uow.run((r) =>
      r.identity.consumeRate([{ bucket: `route:${rule.name}:ip:${ip}`, limit: rule.limit, windowMs: rule.windowMs }], deps.clock.now()),
    );
    if (!allowed) throw new ApiError("RATE_LIMITED", RATE_LIMITED_MESSAGE);
    await next();
  };

/** Spends one of the user's `rule` budget (the same bucket `limitByUser` uses), or throws RATE_LIMITED. Rejecting records nothing. */
export async function consumeUserRate(deps: Pick<AppDeps, "uow" | "clock">, userId: string, rule: RateRule): Promise<void> {
  const allowed = await deps.uow.run((r) =>
    r.identity.consumeRate([{ bucket: `route:${rule.name}:user:${userId}`, limit: rule.limit, windowMs: rule.windowMs }], deps.clock.now()),
  );
  if (!allowed) throw new ApiError("RATE_LIMITED", RATE_LIMITED_MESSAGE);
}

/** Per-user limit for a signed-in route (put it after `requireSession`). Rejecting records nothing. */
export const limitByUser =
  (deps: Pick<AppDeps, "uow" | "clock">, rule: RateRule): MiddlewareHandler =>
  async (c, next) => {
    await consumeUserRate(deps, c.get("userId") as string, rule);
    await next();
  };
