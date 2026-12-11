import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@simplewebauthn/browser", () => ({
  startAuthentication: vi.fn(async () => ({ id: "cred", type: "public-key" })),
  startRegistration: vi.fn(async () => ({ id: "new", type: "public-key" })),
}));

const { passkeyAdd, passkeyJoin, passkeySignIn, passkeySudo, passkeyCancelled } = await import("./passkey");
const browser = await import("@simplewebauthn/browser");

type Call = { url: string; body: unknown; admin: string | null };
function server(answers: Record<string, unknown>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined, admin: new Headers(init.headers).get("x-settle-admin") });
      return new Response(JSON.stringify(answers[url] ?? {}), { status: 200 });
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("passkeys", () => {
  it("signs in: options, the browser's passkey, then verify with the challenge", async () => {
    const calls = server({ "/api/admin/v1/auth/options": { challengeId: "c1", options: { challenge: "x" } }, "/api/admin/v1/auth/verify": { admin: { name: "Ada" } } });
    expect(await passkeySignIn()).toEqual({ name: "Ada" });
    expect(browser.startAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge: "x" } });
    expect(calls.map((c) => c.url)).toEqual(["/api/admin/v1/auth/options", "/api/admin/v1/auth/verify"]);
    expect(calls[1]?.body).toEqual({ challengeId: "c1", response: { id: "cred", type: "public-key" } });
    expect(calls.every((c) => c.admin === "1")).toBe(true);
  });

  it("joins with the token in the body only", async () => {
    const calls = server({ "/api/admin/v1/join/options": { name: "Priya", role: "owner", inviter: "Daniel", challengeId: "c2", options: { rp: {} } }, "/api/admin/v1/join/verify": { admin: { name: "Priya" } } });
    await passkeyJoin("tok123");
    expect(browser.startRegistration).toHaveBeenCalledWith({ optionsJSON: { rp: {} } });
    expect(calls[0]?.body).toEqual({ token: "tok123" });
    expect(calls[1]?.body).toEqual({ token: "tok123", challengeId: "c2", response: { id: "new", type: "public-key" } });
    expect(calls.some((c) => c.url.includes("tok123"))).toBe(false);
  });

  it("confirms it's you (sudo) and adds a passkey by name", async () => {
    const calls = server({ "/api/admin/v1/sudo/options": { challengeId: "c3", options: {} }, "/api/admin/v1/sudo/verify": { sudoUntil: "2026-11-16T13:37:00.000Z" }, "/api/admin/v1/passkeys/options": { challengeId: "c4", options: {} } });
    expect(await passkeySudo()).toBe("2026-11-16T13:37:00.000Z");
    await passkeyAdd("YubiKey");
    expect(calls.map((c) => c.url)).toEqual(["/api/admin/v1/sudo/options", "/api/admin/v1/sudo/verify", "/api/admin/v1/passkeys/options", "/api/admin/v1/passkeys/verify"]);
    expect(calls[3]?.body).toEqual({ challengeId: "c4", response: { id: "new", type: "public-key" }, name: "YubiKey" });
  });

  it("tells a cancelled passkey prompt from a passkey that failed", () => {
    expect(passkeyCancelled(Object.assign(new Error("The operation either timed out or was not allowed."), { name: "NotAllowedError" }))).toBe(true);
    expect(passkeyCancelled(Object.assign(new Error("aborted"), { name: "AbortError", code: "ERROR_CEREMONY_ABORTED" }))).toBe(true);
    expect(passkeyCancelled(new Error("Something else"))).toBe(false);
    expect(passkeyCancelled("x")).toBe(false);
  });
});
