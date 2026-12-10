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
  it("sends JSON with a JSON content-type, and a FormData upload with none of its own (the browser sets the boundary)", async () => {
    respond(200, { ok: 1 });
    await api("/verify/id", { method: "POST", body: JSON.stringify({ nin: "1" }) });
    const form = new FormData();
    form.set("front", new Blob([new Uint8Array([0xff, 0xd8, 0xff])]), "front.jpg");
    await api("/verify/document", { method: "POST", body: form });
    const calls = vi.mocked(fetch).mock.calls as Array<[string, RequestInit]>;
    const json = calls[0]?.[1];
    const upload = calls[1]?.[1];
    expect(new Headers(json?.headers).get("content-type")).toBe("application/json");
    expect(new Headers(upload?.headers).has("content-type")).toBe(false);
    expect(upload?.body).toBe(form);
  });
  it("keeps the API's own words beside the local copy, for pages that show them as they come", async () => {
    respond(400, { error: { code: "CODE_INVALID", message: "That code isn't right. Check it, or ask for a new one." } });
    await expect(api("/recovery/verify")).rejects.toMatchObject({
      code: "CODE_INVALID",
      message: "That code isn't right. Try again.",
      apiMessage: "That code isn't right. Check it, or ask for a new one.",
    });
    respond(503, { error: { code: "VERIFICATION_UNAVAILABLE", message: "We couldn't check that right now." } });
    await expect(api("/recovery/identity")).rejects.toMatchObject({ message: "We couldn't check that right now.", apiMessage: "We couldn't check that right now." });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 502 })));
    await expect(api("/recovery")).rejects.toMatchObject({ code: "UNKNOWN", apiMessage: undefined });
  });
  it("throws ApiError with code, message and status", async () => {
    respond(401, { error: { code: "CODE_INVALID", message: "That code isn't right" } });
    await expect(api("/auth/verify")).rejects.toMatchObject({ code: "CODE_INVALID", message: "That code isn't right. Try again.", status: 401 });
    await expect(api("/auth/verify")).rejects.toBeInstanceOf(ApiError);
  });
  it("words cash-out refusals itself, from the error's detail", async () => {
    const fail = async (code: string, detail?: Record<string, string>) => {
      respond(400, { error: { code, message: "server words", ...(detail ? { detail } : {}) } });
      try {
        await api("/cashouts");
      } catch (e) {
        return e as ApiError;
      }
      throw new Error("expected a failure");
    };
    expect((await fail("PAYOUTS_PAUSED")).message).toBe("Cash outs are paused right now. Your dollars are safe.");
    expect((await fail("INSUFFICIENT_BALANCE")).message).toBe("That's more than your balance.");
    // A limit refusal keeps the API's words: they say getting paid is never paused by a limit.
    expect((await fail("LIMIT_EXCEEDED", { remainingUsd: "150000000" })).message).toBe("server words");
    expect((await fail("ACCOUNT_FROZEN")).message).toBe("Money can't leave your account while we check something. Your balance is safe, and getting paid still works.");
    expect((await fail("AMOUNT_TOO_SMALL", { minUsd: "1000000" })).message).toBe("The smallest cash out is $1.00.");
    expect((await fail("MONEY_OUT_LOCKED", { unlockAt: new Date(Date.now() + 3_600_000).toISOString() })).message).toMatch(/^Cash-outs and sends unlock at \d{2}:\d{2} (today|tomorrow)\.$/);
    const e = await fail("LIMIT_EXCEEDED", { remainingUsd: "150000000" });
    expect(e.detail).toEqual({ remainingUsd: "150000000" });
  });
  it("falls back to the server's words when the detail a message needs is missing", async () => {
    respond(400, { error: { code: "LIMIT_EXCEEDED", message: "server words" } });
    await expect(api("/cashouts")).rejects.toMatchObject({ message: "server words" });
  });
  it("maps a network failure to a calm message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("x"))));
    await expect(api("/me")).rejects.toMatchObject({ code: "NETWORK", status: 0 });
  });
});
