import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { ApiError, handleError, unwrap } from "./errors.js";

/** Every refusal the people, send, withdraw and request routes can return, and its status. */
const PHASE4: Array<[string, number]> = [
  ["SENDS_PAUSED", 503],
  ["RECIPIENT_NOT_FOUND", 404],
  ["RECIPIENT_NOT_READY", 409],
  ["CANNOT_SEND_TO_SELF", 422],
  ["TIER_REQUIRED", 403],
  ["WITHDRAWALS_OFF", 403],
  ["ADDRESS_INVALID", 422],
  ["ADDRESS_COOLING_OFF", 423],
  ["ADDRESS_BLOCKED", 422],
  ["ADDRESS_IS_SETTLE_USER", 422],
  ["SCREENING_UNAVAILABLE", 503],
  ["REQUEST_NOT_FOUND", 404],
  ["FEE_UNAVAILABLE", 503],
  ["QUOTE_EXPIRED", 409],
  ["MONEY_OUT_LOCKED", 423],
  ["WALLET_NOT_READY", 409],
  ["LIMIT_EXCEEDED", 422],
  ["INSUFFICIENT_BALANCE", 422],
];

/** Phase 5: compliance, tiers and recovery. */
const PHASE5: Array<[string, number]> = [
  ["ID_MISMATCH", 422],
  ["ID_IN_USE", 409],
  ["ID_NOT_FOUND", 422],
  ["VERIFICATION_UNAVAILABLE", 503],
  ["VERIFICATION_IN_REVIEW", 409],
  ["TIER_OFF", 403],
  ["ACCOUNT_FROZEN", 423],
  ["RECOVERY_NO_MATCH", 422],
  ["RECOVERY_EXPIRED", 410],
  ["RECOVERY_OFF", 403],
  ["CONTACT_IN_USE", 409],
  ["NOT_ME_USED", 410],
  ["UPLOAD_INVALID", 422],
];

/** Phase 6: reconciliation, adjustments and the admin console. */
const PHASE6: Array<[string, number]> = [
  ["ADMIN_SIGNIN_FAILED", 401],
  ["ADMIN_SESSION_EXPIRED", 401],
  ["ADMIN_FORBIDDEN", 403],
  ["ADMIN_SUDO_REQUIRED", 403],
  ["ADMIN_REASON_REQUIRED", 422],
  ["ADMIN_REASON_PII", 422],
  ["ADMIN_INVITE_INVALID", 410],
  ["ADMIN_LAST_OWNER", 409],
  ["ADMIN_LAST_PASSKEY", 409],
  ["RECON_RUNNING", 409],
  ["RECON_CASE_RESOLVED", 409],
  ["ADJUSTMENT_SAME_ADMIN", 409],
  ["ADJUSTMENT_NEEDS_OWNER", 403],
  ["ADJUSTMENT_NOT_PENDING", 409],
  ["ADJUSTMENT_INSUFFICIENT", 422],
  ["ADJUSTMENT_EXPIRED", 410],
  ["ADJUSTMENT_TOO_LARGE", 422],
  ["CONFIG_SCHEDULE_PENDING", 409],
  ["CONFIG_INVALID", 422],
  ["CONFIG_UNCHANGED", 409],
  ["CONFIG_CONFIRM_REQUIRED", 422],
  ["UNFREEZE_REFUSED", 409],
  ["NOT_FROZEN", 409],
];

function app(log = vi.fn()) {
  const a = new Hono();
  a.onError(handleError(log));
  a.get("/boom", () => {
    throw new Error("secret stack detail postgres://user:pw@host");
  });
  const throwing = (code: string) => () => {
    throw new ApiError(code, "msg");
  };
  for (const code of [...PHASE4.map(([c]) => c), ...PHASE5.map(([c]) => c), ...PHASE6.map(([c]) => c), "VALIDATION", "UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "USERNAME_TAKEN", "RATE_LIMITED", "CODE_INVALID", "CODE_EXPIRED", "BANK_ACCOUNT_UNRESOLVED", "PROVIDER_UNAVAILABLE", "PROVIDER_REJECTED", "PAYOUT_DECLINED", "NOTIFY_REJECTED"]) {
    a.get(`/e/${code}`, throwing(code));
  }
  return { a, log };
}

describe("error mapping", () => {
  it("every new error code maps to its status", async () => {
    for (const [code, status] of [...PHASE5, ...PHASE6]) {
      const res = await app().a.request(`/e/${code}`);
      expect(res.status, code).toBe(status);
    }
  });

  it.each([
    ["VALIDATION", 400],
    ["UNAUTHENTICATED", 401],
    ["FORBIDDEN", 403],
    ["NOT_FOUND", 404],
    ["CONFLICT", 409],
    ["USERNAME_TAKEN", 409],
    ["RATE_LIMITED", 429],
    ["CODE_INVALID", 400],
    ["CODE_EXPIRED", 400],
    ["BANK_ACCOUNT_UNRESOLVED", 422],
    ["PROVIDER_UNAVAILABLE", 503],
    ["PROVIDER_REJECTED", 502],
    ["PAYOUT_DECLINED", 502],
    ["NOTIFY_REJECTED", 502],
    ...PHASE4,
    ...PHASE5,
  ])("%s -> %i with { error: { code, message } }", async (code, status) => {
    const res = await app().a.request(`/e/${code}`);
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: { code, message: "msg" } });
  });

  it("an unexpected error is a generic 500, logged, with no detail in the response", async () => {
    const { a, log } = app();
    const res = await a.request("/boom");
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: { code: "INTERNAL", message: "Something went wrong" } });
    expect(text).not.toMatch(/secret|postgres|stack| at /);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("unwrap turns outcomes into values or errors", () => {
    expect(unwrap({ kind: "ok", value: 1 })).toBe(1);
    expect(() => unwrap({ kind: "rejected", code: "NOT_FOUND", message: "x" })).toThrow(ApiError);
    try {
      unwrap({ kind: "rejected", code: "BANK_ACCOUNT_UNRESOLVED", message: "PROVIDER-SECRET-TEXT" });
      expect.unreachable();
    } catch (e) {
      expect((e as ApiError).message).not.toContain("PROVIDER-SECRET-TEXT");
      expect((e as ApiError).detail).toBe("PROVIDER-SECRET-TEXT");
    }
    try {
      unwrap({ kind: "rejected", code: "NOTIFY_REJECTED", message: "PROVIDER-SECRET-TEXT" });
      expect.unreachable();
    } catch (e) {
      expect((e as ApiError).message).not.toContain("PROVIDER-SECRET-TEXT");
      expect((e as ApiError).detail).toBe("PROVIDER-SECRET-TEXT");
    }
    expect(() => unwrap({ kind: "unknown", evidence: "timeout" })).toThrow(/Try again/);
  });
});
