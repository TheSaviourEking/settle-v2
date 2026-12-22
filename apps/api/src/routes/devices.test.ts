import { deviceToken } from "@settle/application";
import { NotMeDeviceResponse } from "@settle/contracts";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { cookieOf, freshIp, json, signUpUser, useApi, type CallOpts } from "../testing/harness.js";
import { seedMoneyConfig } from "../testing/money.js";
import { recoverAda } from "../testing/recovery.js";

const SECRET = "not-me-token-secret-0123456789abcdef";
const logged: string[] = [];
const api = useApi(
  { NOT_ME_TOKEN_SECRET: SECRET },
  { logger: { info: (e, f) => void logged.push(JSON.stringify([e, f])), warn: (e, f) => void logged.push(JSON.stringify([e, f])), error: (e, f) => void logged.push(JSON.stringify([e, f])), child() { return this; } } },
);
beforeEach(async () => {
  logged.length = 0;
  await seedMoneyConfig(api);
});

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const deviceCookie = (res: Response): string | undefined => /settle_device=([^;,]*)/.exec(res.headers.get("set-cookie") ?? "")?.[1];

/** Signs `email` in through the public routes, from the browser holding `device`. */
async function signIn(email: string, o: { device?: string; headers?: CallOpts["headers"]; origin?: null } = {}): Promise<Response> {
  const ip = freshIp();
  await api.call("POST", "/v1/auth/code", { json: { contact: email }, ip });
  const code = await api.composed.services.fakes?.notifier.lastCode(email);
  const headers = { ...o.headers, ...(o.device === undefined ? {} : { cookie: `settle_device=${o.device}` }) };
  return api.call("POST", "/v1/auth/verify", { json: { contact: email, code }, ip, headers, ...(o.origin === null ? { origin: null } : {}) });
}
const announced = () => api.t.owner<{ id: string }[]>`select payload ->> 'sessionId' as id from outbox where payload ->> 'template' = 'new_sign_in' order by created_at`;
const me = async (token: string) => (await api.call("GET", "/v1/me", { cookie: token })).status;
const press = (token: unknown, o: CallOpts = {}) => api.call("POST", "/v1/not-me/device", { json: { token }, ip: freshIp(), ...o });
const errorOf = async (res: Response) => (await json(res))["error"];

describe("the settle_device cookie", () => {
  it("is set on sign-up, sign-in and recovery, host-only, HttpOnly, Secure, Lax, for a year", async () => {
    await signUpUser(api, "ada");
    expect(await api.t.owner`select 1 from user_devices`).toHaveLength(1);
    const res = await signIn("ada@example.com");
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith("settle_device="));
    expect(cookie).toMatch(/^settle_device=[A-Za-z0-9_-]{43}; Max-Age=31536000; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    // Only its hash is stored.
    const rows = await api.t.owner<{ device_sha256: string }[]>`select device_sha256 from user_devices`;
    expect(rows.map((r) => r.device_sha256)).toContain(sha(deviceCookie(res) ?? ""));
    expect(JSON.stringify(rows)).not.toContain(deviceCookie(res) ?? "?");
    const recovered = (await recoverAda(api)).verify;
    expect(deviceCookie(recovered)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("a browser keeps its own value, and signing in again from it sends nothing", async () => {
    await signUpUser(api, "ada");
    const first = deviceCookie(await signIn("ada@example.com")) ?? "";
    expect(await announced()).toHaveLength(1);
    const again = await signIn("ada@example.com", { device: first });
    expect(deviceCookie(again)).toBe(first);
    expect(await announced()).toHaveLength(1);
  });

  it("a malformed or oversized value counts as none, and a fresh one is issued", async () => {
    await signUpUser(api, "ada");
    for (const bad of ["x", "a".repeat(5000), `${"a".repeat(42)}!`, ""]) {
      await api.t.owner`delete from sign_in_codes`;
      await api.t.owner`delete from rate_events`;
      const res = await signIn("ada@example.com", { device: bad });
      expect(res.status, bad.slice(0, 10)).toBe(200);
      expect(deviceCookie(res)).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(deviceCookie(res)).not.toBe(bad);
    }
    expect(await announced()).toHaveLength(4);
  });

  it("is not set without a successful sign-in, and never signs anyone in", async () => {
    const stranger = await signIn("nobody@example.com");
    expect(await json(stranger)).toMatchObject({ kind: "signup" });
    expect(deviceCookie(stranger)).toBeUndefined();
    const wrong = await api.call("POST", "/v1/auth/verify", { json: { contact: "nobody@example.com", code: "000000" }, ip: freshIp() });
    expect(wrong.status).not.toBe(200);
    expect(deviceCookie(wrong)).toBeUndefined();
    await signUpUser(api, "ada");
    const device = deviceCookie(await signIn("ada@example.com")) ?? "";
    expect((await api.call("GET", "/v1/me", { headers: { cookie: `settle_device=${device}` } })).status).toBe(401);
  });

  it("a native client, which keeps no cookie, is announced and gets none", async () => {
    await signUpUser(api, "ada");
    const res = await signIn("ada@example.com", { headers: { "x-settle-client": "mobile" }, origin: null });
    expect(await json(res)).toMatchObject({ kind: "session" });
    expect(deviceCookie(res)).toBeUndefined();
    expect(await announced()).toHaveLength(1);
  });
});

describe("POST /v1/not-me/device", () => {
  async function intruder() {
    const ada = await signUpUser(api, "ada");
    const res = await signIn("ada@example.com", { headers: { "user-agent": "curl/8 secret-ua-marker" } });
    const theirs = cookieOf(res) ?? "";
    const [row] = await announced();
    return { ada, theirs, token: deviceToken(SECRET, row?.id ?? "") };
  }

  it("needs no sign-in, signs out that session only, and says when it already was", async () => {
    const { ada, theirs, token } = await intruder();
    expect([await me(ada.token), await me(theirs)]).toEqual([200, 200]);
    const res = await press(token);
    expect(res.status).toBe(200);
    expect(NotMeDeviceResponse.parse(await json(res))).toEqual({ signedOut: true });
    expect([await me(ada.token), await me(theirs)]).toEqual([200, 401]);
    const again = await press(token);
    expect(again.status).toBe(410);
    expect(await errorOf(again)).toMatchObject({ code: "NOT_ME_USED", message: "That device is already signed out.", detail: { state: "used" } });
    expect((await api.t.owner<{ frozen_at: Date | null }[]>`select frozen_at from users`)[0]?.frozen_at).toBeNull();
    const written = logged.join("\n");
    for (const secret of [token, sha(token), "secret-ua-marker"]) expect(written).not.toContain(secret);
  });

  it("an unknown token is not a valid link; the body is a token and nothing else; a foreign origin is refused", async () => {
    const { theirs, token } = await intruder();
    const unknown = await press("x".repeat(43));
    expect(unknown.status).toBe(410);
    expect(await errorOf(unknown)).toMatchObject({ code: "NOT_ME_USED", detail: { state: "expired" } });
    for (const body of [{}, { token, userId: "x" }, { token: "" }]) expect((await api.call("POST", "/v1/not-me/device", { json: body, ip: freshIp() })).status).toBe(400);
    expect((await press(token, { origin: "https://evil.example" })).status).toBe(403);
    expect((await api.call("GET", `/v1/not-me/device?t=${token}`)).status).toBe(404);
    expect(await me(theirs)).toBe(200);
  });

  it("is limited per address like the other not-me press", async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i++) expect((await press("x".repeat(43), { ip })).status).toBe(410);
    expect((await press("x".repeat(43), { ip })).status).toBe(429);
  });
});
