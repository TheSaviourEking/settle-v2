import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { ApiError, handleError, unwrap } from "./errors.js";

function app(log = vi.fn()) {
  const a = new Hono();
  a.onError(handleError(log));
  a.get("/boom", () => {
    throw new Error("secret stack detail postgres://user:pw@host");
  });
  const throwing = (code: string) => () => {
    throw new ApiError(code, "msg");
  };
  for (const code of ["VALIDATION", "UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "USERNAME_TAKEN", "RATE_LIMITED", "CODE_INVALID", "CODE_EXPIRED", "BANK_ACCOUNT_UNRESOLVED", "PROVIDER_UNAVAILABLE", "PROVIDER_REJECTED", "PAYOUT_DECLINED", "NOTIFY_REJECTED"]) {
    a.get(`/e/${code}`, throwing(code));
  }
  return { a, log };
}

describe("error mapping", () => {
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
