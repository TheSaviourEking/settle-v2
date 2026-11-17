import type { Outcome } from "@settle/contracts";
import type { Context, ErrorHandler, NotFoundHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ZodType, ZodTypeDef } from "zod";

const STATUS: Record<string, ContentfulStatusCode> = {
  VALIDATION: 400,
  USERNAME_INVALID: 400,
  CODE_INVALID: 400,
  CODE_EXPIRED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  USERNAME_TAKEN: 409,
  BANK_ACCOUNT_UNRESOLVED: 422,
  RATE_LIMITED: 429,
  PROVIDER_UNAVAILABLE: 503,
};

/** A failure the client may see: a stable code and a message written for people. */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** The original text of a provider/use-case rejection. Logged, never sent to the client. */
    readonly detail?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const body = (code: string, message: string) => ({ error: { code, message } });
const INTERNAL = body("INTERNAL", "Something went wrong");

export type ErrorLog = (message: string, err: unknown) => void;

/** Response shape `{ error: { code, message } }`. Anything unexpected is a generic 500 and is logged, never echoed. */
export function handleError(log: ErrorLog): ErrorHandler {
  return (err, c) => {
    if (err instanceof ApiError) {
      if (err.detail !== undefined) log(`rejected ${err.code}`, err.detail);
      const status = STATUS[err.code];
      if (status) return c.json(body(err.code, err.message), status);
      log(`unmapped error code ${err.code}`, err);
      return c.json(INTERNAL, 500);
    }
    if (err instanceof HTTPException && err.status < 500) {
      return c.json(body("VALIDATION", err.status === 413 ? "Request too large" : "Invalid request"), err.status);
    }
    log("unhandled error", err);
    return c.json(INTERNAL, 500);
  };
}

export const handleNotFound: NotFoundHandler = (c) => c.json(body("NOT_FOUND", "Not found"), 404);

export const tooLarge = (c: Context) => c.json(body("VALIDATION", "Request too large"), 413);

/** What clients are told for an outcome's error code. Provider and use-case text is never forwarded. */
const MESSAGES: Record<string, string> = {
  VALIDATION: "That request was not valid",
  USERNAME_INVALID: "Username must be 3-20 letters, digits or underscores, starting with a letter",
  CODE_INVALID: "Invalid code",
  CODE_EXPIRED: "Code expired",
  UNAUTHENTICATED: "Sign in to continue",
  FORBIDDEN: "Not allowed",
  NOT_FOUND: "Not found",
  CONFLICT: "That conflicts with the current state",
  USERNAME_TAKEN: "Username is taken",
  BANK_ACCOUNT_UNRESOLVED: "Bank account could not be verified",
  RATE_LIMITED: "Too many requests. Try again later.",
  PROVIDER_UNAVAILABLE: "Temporarily unavailable. Try again.",
};

/** The value of an `ok` outcome; anything else becomes the matching client-visible error with a fixed message. */
export function unwrap<T>(o: Outcome<T>): T {
  if (o.kind === "ok") return o.value;
  if (o.kind === "rejected") throw new ApiError(o.code, MESSAGES[o.code] ?? "Something went wrong", o.message);
  // `unknown` is evidence for logs, not for clients.
  throw new ApiError("PROVIDER_UNAVAILABLE", "Temporarily unavailable. Try again.", o.evidence);
}

/** Parses a JSON body. Names the offending fields, never echoes values. */
export async function parseJson<T>(c: Context, schema: ZodType<T, ZodTypeDef, unknown>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError("VALIDATION", "Request body must be valid JSON");
  }
  return parseWith(schema, raw);
}

export function parseWith<T>(schema: ZodType<T, ZodTypeDef, unknown>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  const fields = [...new Set(r.error.issues.map((i) => i.path.join(".") || "request"))].join(", ");
  throw new ApiError("VALIDATION", `Invalid ${fields}`);
}
