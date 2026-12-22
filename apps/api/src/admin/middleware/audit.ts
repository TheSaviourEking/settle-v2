import { checkNote } from "@settle/application";
import type { Context } from "hono";
import { ApiError } from "../../middleware/errors.js";
import type { AdminAppEnv } from "../types.js";

export const REASON_MAX = 500;

/**
 * The reason a console change carries (D17), checked by `checkNote` and refused in the console's own words (never the
 * CLI's `--note` texts). Returns the trimmed reason.
 */
export function reasonOf(body: { reason?: unknown }): string {
  const c = checkNote(typeof body.reason === "string" ? body.reason : undefined);
  if ("note" in c) return c.note;
  if (c.error === "pii") {
    throw new ApiError("ADMIN_REASON_PII", "Name things by id: a reason can't hold an ID, account or phone number, a date or an email.", undefined, { kind: c.kind });
  }
  if (c.error === "too_long") throw new ApiError("ADMIN_REASON_REQUIRED", "Keep the reason under 500 characters.", undefined, { max: String(REASON_MAX) });
  throw new ApiError("ADMIN_REASON_REQUIRED", "Add a reason. Every change in the console says why.");
}

/**
 * Who an audit row names, from `c.var.admin`. It writes nothing: the use case writes the row in the change's own
 * transaction (D17).
 */
export function auditOf(c: Context<AdminAppEnv>): { actor: string; adminId: string; requestId: string; auth: string } {
  const a = c.get("admin");
  return { actor: `admin:${a.adminId}`, adminId: a.adminId, requestId: a.requestId, auth: a.auth };
}
