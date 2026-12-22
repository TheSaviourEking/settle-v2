import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import { adminApi, adminPost, nav } from "./api";

const reply = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => vi.unstubAllGlobals());

describe("adminApi", () => {
  it("reads /api/admin/v1 with the browser's cookie and no console header", async () => {
    const f = reply(200, { ok: 1 });
    vi.stubGlobal("fetch", f);
    expect(await adminApi("/overview")).toEqual({ ok: 1 });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/admin/v1/overview");
    expect(init.credentials).toBe("include");
    expect(new Headers(init.headers).has("x-settle-admin")).toBe(false);
  });

  it("sends x-settle-admin: 1 on every write", async () => {
    const f = reply(200, {});
    vi.stubGlobal("fetch", f);
    await adminPost("/users/ada/notes", { text: "hi" });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("x-settle-admin")).toBe("1");
    expect(new Headers(init.headers).get("content-type")).toBe("application/json");
  });

  it("throws ApiError in the console's words, never the API's command-line text", async () => {
    vi.stubGlobal("fetch", reply(400, { error: { code: "ADMIN_REASON_REQUIRED", message: "Add --note to say why." } }));
    const e = await adminPost("/x", {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe("ADMIN_REASON_REQUIRED");
    expect((e as ApiError).message).toBe("Add a reason. Every change in the console says why.");
  });

  it("sends the browser to sign-in when the session has ended", async () => {
    vi.stubGlobal("fetch", reply(401, { error: { code: "ADMIN_SESSION_EXPIRED", message: "Your session ended." } }));
    const to = vi.spyOn(nav, "to").mockImplementation(() => {});
    await expect(adminApi("/me")).rejects.toBeInstanceOf(ApiError);
    expect(to).toHaveBeenCalledWith("/admin/signin?expired=1");
  });
});
