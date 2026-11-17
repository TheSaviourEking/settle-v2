import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "./api";

const respond = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

afterEach(() => vi.unstubAllGlobals());

describe("api", () => {
  it("returns parsed JSON on success and sends credentials", async () => {
    respond(200, { ok: 1 });
    await expect(api("/me")).resolves.toEqual({ ok: 1 });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/me");
    expect(init.credentials).toBe("include");
  });
  it("throws ApiError with code, message and status", async () => {
    respond(401, { error: { code: "CODE_INVALID", message: "That code isn't right" } });
    await expect(api("/auth/verify")).rejects.toMatchObject({ code: "CODE_INVALID", message: "That code isn't right. Try again.", status: 401 });
    await expect(api("/auth/verify")).rejects.toBeInstanceOf(ApiError);
  });
  it("maps a network failure to a calm message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("x"))));
    await expect(api("/me")).rejects.toMatchObject({ code: "NETWORK", status: 0 });
  });
});
