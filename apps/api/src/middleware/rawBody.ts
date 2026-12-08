import { MAX_UPLOAD_BYTES } from "@settle/application";
import { bodyLimit } from "hono/body-limit";
import type { MiddlewareHandler } from "hono";
import { tooLarge } from "./errors.js";
import type { AppEnv } from "../types.js";

export const HOOK_BODY_LIMIT = 256 * 1024;
export const API_BODY_LIMIT = 64 * 1024;
/**
 * The document routes: three photos of at most `MAX_UPLOAD_BYTES` each (front, back, selfie), plus the form around
 * them. Caddy (deploy/Caddyfile, `request_body @upload`) admits 16MB on exactly these paths under /api and 1MB
 * elsewhere: keep its limit at or above this one (rawBody.test.ts checks).
 */
export const UPLOAD_BODY_LIMIT = 3 * MAX_UPLOAD_BYTES + API_BODY_LIMIT;
/** The only paths that take an upload; everything else is small JSON. */
export const UPLOAD_PATHS: ReadonlySet<string> = new Set(["/v1/verify/document", "/v1/recovery/document"]);

export const limitBody = (maxSize: number): MiddlewareHandler => bodyLimit({ maxSize, onError: tooLarge });

/**
 * Keeps the exact bytes of the request, before any JSON parsing: webhook signatures are over raw
 * bytes, and re-serialised JSON never verifies. Compose after `limitBody(HOOK_BODY_LIMIT)`.
 */
export const rawBody: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("rawBody", new Uint8Array(await c.req.arrayBuffer()));
  await next();
};
