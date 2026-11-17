import { bodyLimit } from "hono/body-limit";
import type { MiddlewareHandler } from "hono";
import { tooLarge } from "./errors.js";
import type { AppEnv } from "../types.js";

export const HOOK_BODY_LIMIT = 256 * 1024;
export const API_BODY_LIMIT = 64 * 1024;

export const limitBody = (maxSize: number): MiddlewareHandler => bodyLimit({ maxSize, onError: tooLarge });

/**
 * Keeps the exact bytes of the request, before any JSON parsing: webhook signatures are over raw
 * bytes, and re-serialised JSON never verifies. Compose after `limitBody(HOOK_BODY_LIMIT)`.
 */
export const rawBody: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("rawBody", new Uint8Array(await c.req.arrayBuffer()));
  await next();
};
