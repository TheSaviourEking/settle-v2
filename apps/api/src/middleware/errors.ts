import { detailOf } from "@settle/application";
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
  PROVIDER_REJECTED: 502,
  PAYOUT_DECLINED: 502,
  NOTIFY_REJECTED: 502,
  AMOUNT_TOO_SMALL: 422,
  AMOUNT_TOO_LARGE: 422,
  LIMIT_EXCEEDED: 422,
  INSUFFICIENT_BALANCE: 422,
  PAYOUTS_PAUSED: 503,
  MONEY_OUT_LOCKED: 423,
  QUOTE_EXPIRED: 409,
  BANK_ACCOUNT_NOT_FOUND: 404,
  WALLET_NOT_READY: 409,
  SENDS_PAUSED: 503,
  RECIPIENT_NOT_FOUND: 404,
  RECIPIENT_NOT_READY: 409,
  CANNOT_SEND_TO_SELF: 422,
  TIER_REQUIRED: 403,
  WITHDRAWALS_OFF: 403,
  ADDRESS_INVALID: 422,
  ADDRESS_COOLING_OFF: 423,
  ADDRESS_BLOCKED: 422,
  ADDRESS_IS_SETTLE_USER: 422,
  SCREENING_UNAVAILABLE: 503,
  REQUEST_NOT_FOUND: 404,
  FEE_UNAVAILABLE: 503,
  ID_MISMATCH: 422,
  ID_IN_USE: 409,
  ID_NOT_FOUND: 422,
  VERIFICATION_UNAVAILABLE: 503,
  VERIFICATION_IN_REVIEW: 409,
  TIER_OFF: 403,
  ACCOUNT_FROZEN: 423,
  RECOVERY_NO_MATCH: 422,
  RECOVERY_EXPIRED: 410,
  RECOVERY_OFF: 403,
  CONTACT_IN_USE: 409,
  NOT_ME_USED: 410,
  UPLOAD_INVALID: 422,
  ADMIN_SIGNIN_FAILED: 401,
  ADMIN_SESSION_EXPIRED: 401,
  ADMIN_FORBIDDEN: 403,
  ADMIN_SUDO_REQUIRED: 403,
  ADMIN_REASON_REQUIRED: 422,
  ADMIN_REASON_PII: 422,
  ADMIN_INVITE_INVALID: 410,
  ADMIN_LAST_OWNER: 409,
  ADMIN_LAST_PASSKEY: 409,
  RECON_RUNNING: 409,
  RECON_CASE_RESOLVED: 409,
  ADJUSTMENT_SAME_ADMIN: 409,
  ADJUSTMENT_NEEDS_OWNER: 403,
  ADJUSTMENT_NOT_PENDING: 409,
  ADJUSTMENT_INSUFFICIENT: 422,
  ADJUSTMENT_EXPIRED: 410,
  ADJUSTMENT_TOO_LARGE: 422,
  CONFIG_SCHEDULE_PENDING: 409,
  CONFIG_INVALID: 422,
  CONFIG_UNCHANGED: 409,
  CONFIG_CONFIRM_REQUIRED: 422,
  UNFREEZE_REFUSED: 409,
  NOT_FROZEN: 409,
};

/** A failure the client may see: a stable code and a message written for people. */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** The original text of a provider/use-case rejection. Logged, never sent to the client. */
    readonly detail?: string,
    /** Structured facts the client may show (a remaining limit, an unlock time). Sent as `error.detail`. */
    readonly data?: Record<string, string>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const body = (code: string, message: string, detail?: Record<string, string>) => ({ error: { code, message, ...(detail ? { detail } : {}) } });
const INTERNAL = body("INTERNAL", "Something went wrong");

export type ErrorLog = (message: string, err: unknown) => void;

/** Response shape `{ error: { code, message } }`. Anything unexpected is a generic 500 and is logged, never echoed. */
export function handleError(log: ErrorLog): ErrorHandler {
  return (err, c) => {
    if (err instanceof ApiError) {
      if (err.detail !== undefined) log(`rejected ${err.code}`, err.detail);
      const status = STATUS[err.code];
      if (status) return c.json(body(err.code, err.message, err.data), status);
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

/**
 * Codes whose text may originate with a provider: clients get a fixed message and the original
 * goes to the log. Every other code carries a message we wrote in application or domain code.
 */
const SCRUBBED: Record<string, string> = {
  BANK_ACCOUNT_UNRESOLVED: "Bank account could not be verified",
  PROVIDER_UNAVAILABLE: "Temporarily unavailable. Try again.",
  PROVIDER_REJECTED: "The provider could not complete that request",
  PAYOUT_DECLINED: "The provider could not complete that request",
  NOTIFY_REJECTED: "The notification could not be sent",
};

/** The value of an `ok` outcome; anything else becomes the matching client-visible error. */
export function unwrap<T>(o: Outcome<T>): T {
  if (o.kind === "ok") return o.value;
  if (o.kind === "rejected") {
    const fixed = SCRUBBED[o.code];
    if (fixed !== undefined) throw new ApiError(o.code, fixed, o.message);
    throw new ApiError(o.code, o.message, undefined, detailOf(o));
  }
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
