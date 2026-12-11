import { changeRole, inviteFromCli } from "@settle/application";
import { loadAdminEnv, type AdminEnv } from "@settle/config";
import { newId, type AdminRole } from "@settle/contracts";
import { createFakePasskeys, fakePasskey, FixedClock } from "@settle/fakes";
import { createLogger } from "@settle/observability";
import type { Notifier } from "@settle/ports";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseJson, unwrap } from "../middleware/errors.js";
import { useApi } from "../testing/harness.js";
import { composeAdmin, type ComposedAdmin } from "./compose.js";
import { requireAdmin, requirePerm, requireSudo } from "./middleware/adminSession.js";
import { auditOf, reasonOf } from "./middleware/audit.js";
import { z } from "zod";

const ORIGIN = "https://admin.settle.test";
const RP_ID = "admin.settle.test";
const NOW = new Date("2026-12-10T10:00:00Z");
const MIN = 60_000;

// The customer api's harness: its database (as the app login) and the customer app, for the "no crossing" test.
const api = useApi();
const passkeys = createFakePasskeys();
let clock: FixedClock;
let lines: string[];
let sent: Array<{ to: string; data: Record<string, string> }>;
let admin: ComposedAdmin;

function adminEnv(over: Record<string, string> = {}): AdminEnv {
  return loadAdminEnv({
    NODE_ENV: "test",
    SETTLE_ENV: "ci",
    EMAIL_PROVIDER: "fake",
    DATABASE_ADMIN_URL: "postgres://unused:unused@localhost:1/unused",
    ADMIN_ORIGIN: ORIGIN,
    ADMIN_RP_ID: RP_ID,
    TRUST_PROXY: "true",
    ...over,
  });
}

beforeAll(async () => {
  clock = new FixedClock(NOW);
  const notifier: Notifier = {
    send: async (m) => {
      sent.push({ to: m.to, data: m.data });
      return { kind: "ok", value: undefined };
    },
  };
  admin = await composeAdmin(adminEnv(), {
    db: api.t.adminDb,
    clock: { now: () => clock.now() },
    passkeys,
    notifier,
    logger: createLogger({ service: "admin", env: "ci", sink: (l) => lines.push(l) }),
  });
  // A console write the later tasks will add, built from this task's middleware: changing another admin's role.
  admin.app.post("/v1/_probe/role", requireAdmin(admin.services), requirePerm("team.manage"), requireSudo(admin.services), async (c) => {
    const body = await parseJson(c, z.object({ adminId: z.string(), role: z.enum(["owner", "operations", "support", "read_only"]), reason: z.unknown() }));
    const reason = reasonOf(body);
    const a = c.get("admin");
    expect(auditOf(c)).toEqual({ actor: `admin:${a.adminId}`, adminId: a.adminId, requestId: a.requestId, auth: a.auth });
    return c.json(unwrap(await changeRole(admin.services, a, { adminId: body.adminId, role: body.role, reason })));
  });
});

beforeEach(() => {
  clock = new FixedClock(NOW);
  lines = [];
  sent = [];
});

type CallOpts = { json?: unknown; cookie?: string; origin?: string | null; header?: string | null; ip?: string };
let ipN = 0;
const freshIp = (): string => `192.0.2.${(ipN++ % 250) + 1}`;

function call(method: "GET" | "POST", path: string, o: CallOpts = {}): Promise<Response> {
  const headers = new Headers();
  if (o.json !== undefined) headers.set("content-type", "application/json");
  if (o.cookie) headers.set("cookie", `__Host-settle_admin=${o.cookie}`);
  const origin = o.origin === undefined ? (method === "GET" ? null : ORIGIN) : o.origin;
  if (origin !== null) headers.set("origin", origin);
  const header = o.header === undefined ? (method === "GET" ? null : "1") : o.header;
  if (header !== null) headers.set("x-settle-admin", header);
  headers.set("x-forwarded-for", o.ip ?? "203.0.113.9");
  return Promise.resolve(admin.app.request(path, { method, headers, ...(o.json !== undefined ? { body: JSON.stringify(o.json) } : {}) }));
}

const body = async (res: Response): Promise<Record<string, any>> => (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const cookieOf = (res: Response): string | undefined => /__Host-settle_admin=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];

async function seedAdmin(o: { email: string; name: string; role: AdminRole; cred: string }): Promise<string> {
  const id = newId();
  const reg = await passkeys.verifyRegistration({ response: fakePasskey(o.cred), challenge: "x", origin: ORIGIN, rpId: RP_ID });
  if (reg.kind !== "ok") throw new Error("seed");
  await api.t.adminUow.run(async (r) => {
    await r.admin.insertAdmin({ id, email: o.email, name: o.name, role: o.role, status: "active", invitedBy: null, createdAt: NOW });
    await r.admin.insertPasskey({ id: newId(), adminId: id, credentialId: o.cred, publicKey: reg.value.publicKey, signCount: 0, transports: [], attachment: "platform", name: "Laptop", createdAt: NOW });
  });
  return id;
}

async function signIn(cred: string, ip = freshIp()): Promise<{ res: Response; token: string }> {
  const opts = await body(await call("POST", "/v1/auth/options", { json: {}, ip }));
  const res = await call("POST", "/v1/auth/verify", { json: { challengeId: opts["challengeId"], response: fakePasskey(cred) }, ip });
  const token = cookieOf(res);
  if (res.status !== 200 || !token) throw new Error(`sign-in failed ${res.status}`);
  return { res, token };
}

const roleOf = async (id: string) => (await api.t.owner<{ role: string }[]>`select role from admins where id = ${id}`)[0]?.role;

describe("admin sign-in", () => {
  it("sign-in sets a host-only strict cookie", async () => {
    await seedAdmin({ email: "olu@settle.test", name: "Olu", role: "owner", cred: "cred-olu" });
    const ip = freshIp();
    const opts = await call("POST", "/v1/auth/options", { json: {}, ip });
    expect(opts.status).toBe(200);
    const o = await body(opts);
    expect(o["options"]).toMatchObject({ rpId: RP_ID, userVerification: "required" });
    const res = await call("POST", "/v1/auth/verify", { json: { challengeId: o["challengeId"], response: fakePasskey("cred-olu") }, ip });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^__Host-settle_admin=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toMatch(/; Max-Age=43200/);
    expect(setCookie).toMatch(/; Path=\//);
    expect(setCookie).toMatch(/; HttpOnly/);
    expect(setCookie).toMatch(/; Secure/);
    expect(setCookie).toMatch(/; SameSite=Strict/);
    expect(setCookie).not.toMatch(/Domain=/i);
    expect((await body(res))["admin"]).toMatchObject({ name: "Olu", role: "owner", email: "olu@settle.test" });
    expect(res.headers.get("cache-control")).toBe("no-store");

    const me = await call("GET", "/v1/me", { cookie: cookieOf(res) ?? "" });
    expect(me.status).toBe(200);
    const m = await body(me);
    expect(m).toMatchObject({ name: "Olu", email: "olu@settle.test", role: "owner", sudoUntil: new Date(NOW.getTime() + 5 * MIN).toISOString() });
    expect(m["permissions"]).toContain("team.manage");
  });

  it("an unknown passkey is ADMIN_SIGNIN_FAILED and sets no cookie", async () => {
    const ip = freshIp();
    const o = await body(await call("POST", "/v1/auth/options", { json: {}, ip }));
    const res = await call("POST", "/v1/auth/verify", { json: { challengeId: o["challengeId"], response: fakePasskey("cred-nobody") }, ip });
    expect(res.status).toBe(401);
    expect((await body(res))["error"]["code"]).toBe("ADMIN_SIGNIN_FAILED");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("no session, a forged one or an ended one is ADMIN_SESSION_EXPIRED", async () => {
    await seedAdmin({ email: "olu@settle.test", name: "Olu", role: "owner", cred: "cred-olu" });
    expect((await body(await call("GET", "/v1/me")))["error"]["code"]).toBe("ADMIN_SESSION_EXPIRED");
    expect((await call("GET", "/v1/me", { cookie: Buffer.alloc(32, 7).toString("base64url") })).status).toBe(401);
    const { token } = await signIn("cred-olu");
    const out = await call("POST", "/v1/auth/signout", { cookie: token });
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toMatch(/__Host-settle_admin=;.*Max-Age=0/);
    expect((await body(await call("GET", "/v1/me", { cookie: token })))["error"]["code"]).toBe("ADMIN_SESSION_EXPIRED");
  });

  it("the sign-in routes are rate-limited per IP: 20 per 15 minutes", async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i++) expect((await call("POST", "/v1/auth/options", { json: {}, ip })).status).toBe(200);
    const limited = await call("POST", "/v1/auth/options", { json: {}, ip });
    expect(limited.status).toBe(429);
    expect((await body(limited))["error"]["code"]).toBe("RATE_LIMITED");
    expect((await call("POST", "/v1/auth/verify", { json: { challengeId: newId(), response: {} }, ip })).status).toBe(429);
    // Another address still signs in.
    expect((await call("POST", "/v1/auth/options", { json: {}, ip: freshIp() })).status).toBe(200);
    // The window passes.
    clock.advance(15 * MIN + 1);
    expect((await call("POST", "/v1/auth/options", { json: {}, ip })).status).toBe(200);
  });

  it("the join routes are rate-limited per IP too", async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i++) expect((await call("POST", "/v1/join/options", { json: { token: "nope" }, ip })).status).toBe(410);
    expect((await call("POST", "/v1/join/options", { json: { token: "nope" }, ip })).status).toBe(429);
    expect((await call("POST", "/v1/join/verify", { json: { token: "nope", challengeId: newId(), response: {} }, ip })).status).toBe(429);
  });
});

describe("request guards", () => {
  it("a POST without x-settle-admin or with a foreign Origin is ADMIN_FORBIDDEN", async () => {
    await seedAdmin({ email: "olu@settle.test", name: "Olu", role: "owner", cred: "cred-olu" });
    const target = await seedAdmin({ email: "ade@settle.test", name: "Ade", role: "support", cred: "cred-ade" });
    const { token } = await signIn("cred-olu");
    const json = { adminId: target, role: "operations", reason: "Promoted after review" };
    for (const o of [{ header: null }, { header: "0" }, { origin: "https://evil.test" }, { origin: null }, { origin: "https://settle.test" }] as CallOpts[]) {
      const res = await call("POST", "/v1/_probe/role", { json, cookie: token, ...o });
      expect(res.status, JSON.stringify(o)).toBe(403);
      expect((await body(res))["error"]["code"]).toBe("ADMIN_FORBIDDEN");
    }
    // The unauthenticated POSTs too: a sign-in cannot be started cross-site.
    expect((await call("POST", "/v1/auth/options", { json: {}, origin: "https://evil.test" })).status).toBe(403);
    expect((await call("POST", "/v1/auth/options", { json: {}, header: null })).status).toBe(403);
    expect((await call("POST", "/v1/join/options", { json: { token: "x" }, origin: "https://evil.test" })).status).toBe(403);
    expect(await roleOf(target)).toBe("support");
    // Same request, properly sent: it goes through.
    const ok = await call("POST", "/v1/_probe/role", { json, cookie: token });
    expect(ok.status).toBe(200);
    expect(await roleOf(target)).toBe("operations");
  });

  it("a read-only admin is forbidden a write with detail.permission", async () => {
    const target = await seedAdmin({ email: "ade@settle.test", name: "Ade", role: "support", cred: "cred-ade" });
    await seedAdmin({ email: "ro@settle.test", name: "Rita", role: "read_only", cred: "cred-ro" });
    const { token } = await signIn("cred-ro");
    const res = await call("POST", "/v1/_probe/role", { json: { adminId: target, role: "owner", reason: "Promoted after review" }, cookie: token });
    expect(res.status).toBe(403);
    expect(await body(res)).toEqual({ error: { code: "ADMIN_FORBIDDEN", message: expect.any(String), detail: { permission: "team.manage" } } });
    expect(await roleOf(target)).toBe("support");
  });

  it("a write past the sudo window is ADMIN_SUDO_REQUIRED and changes nothing", async () => {
    await seedAdmin({ email: "olu@settle.test", name: "Olu", role: "owner", cred: "cred-olu" });
    const target = await seedAdmin({ email: "ade@settle.test", name: "Ade", role: "support", cred: "cred-ade" });
    const { token } = await signIn("cred-olu");
    clock.advance(5 * MIN + 1);
    const json = { adminId: target, role: "operations", reason: "Promoted after review" };
    const res = await call("POST", "/v1/_probe/role", { json, cookie: token });
    expect(res.status).toBe(403);
    expect((await body(res))["error"]["code"]).toBe("ADMIN_SUDO_REQUIRED");
    expect(await roleOf(target)).toBe("support");

    // A passkey check opens the window again.
    const s = await body(await call("POST", "/v1/sudo/options", { json: {}, cookie: token }));
    const v = await call("POST", "/v1/sudo/verify", { json: { challengeId: s["challengeId"], response: fakePasskey("cred-olu", { counter: 1 }) }, cookie: token });
    expect(v.status).toBe(200);
    expect((await body(v))["sudoUntil"]).toBe(new Date(clock.now().getTime() + 5 * MIN).toISOString());
    expect((await call("POST", "/v1/_probe/role", { json, cookie: token })).status).toBe(200);
    expect(await roleOf(target)).toBe("operations");
  });

  it("a reason with a phone number is ADMIN_REASON_PII", async () => {
    await seedAdmin({ email: "olu@settle.test", name: "Olu", role: "owner", cred: "cred-olu" });
    const target = await seedAdmin({ email: "ade@settle.test", name: "Ade", role: "support", cred: "cred-ade" });
    const { token } = await signIn("cred-olu");
    const res = await call("POST", "/v1/_probe/role", { json: { adminId: target, role: "operations", reason: "called her on +234 803 123 4567" }, cookie: token });
    expect(res.status).toBe(422);
    const b = await body(res);
    expect(b).toEqual({
      error: { code: "ADMIN_REASON_PII", message: "Name things by id: a reason can't hold an ID, account or phone number, a date or an email.", detail: { kind: "number" } },
    });
    expect(JSON.stringify(b)).not.toContain("--note");
    expect(await roleOf(target)).toBe("support");
  });

  it("a missing reason and a 501-character reason are ADMIN_REASON_REQUIRED", async () => {
    await seedAdmin({ email: "olu@settle.test", name: "Olu", role: "owner", cred: "cred-olu" });
    const target = await seedAdmin({ email: "ade@settle.test", name: "Ade", role: "support", cred: "cred-ade" });
    const { token } = await signIn("cred-olu");
    for (const reason of [undefined, "", "   ", 42]) {
      const res = await call("POST", "/v1/_probe/role", { json: { adminId: target, role: "operations", reason }, cookie: token });
      expect(res.status).toBe(422);
      expect(await body(res)).toEqual({ error: { code: "ADMIN_REASON_REQUIRED", message: "Add a reason. Every change in the console says why." } });
    }
    const long = await call("POST", "/v1/_probe/role", { json: { adminId: target, role: "operations", reason: "x".repeat(501) }, cookie: token });
    expect(await body(long)).toEqual({ error: { code: "ADMIN_REASON_REQUIRED", message: "Keep the reason under 500 characters.", detail: { max: "500" } } });
    expect(await roleOf(target)).toBe("support");
  });
});

describe("joining", () => {
  it("an invite link joins with a passkey, once, and signs the new admin in", async () => {
    await seedAdmin({ email: "olu@settle.test", name: "Olu", role: "owner", cred: "cred-olu" });
    const inv = await inviteFromCli(
      { uow: api.t.adminUow, clock, random: { bytes: (n) => new Uint8Array(Buffer.alloc(n, 9)), digits: (n) => "1".repeat(n) }, adminOrigin: ORIGIN },
      { email: "new@settle.test", name: "Nkem", role: "support", actor: "ops-cli:test", note: "First support hire" },
    );
    if (inv.kind !== "ok") throw new Error("invite");
    const token = new URLSearchParams(new URL(inv.value.link).hash.slice(1)).get("t") ?? "";
    const ip = freshIp();
    const o = await call("POST", "/v1/join/options", { json: { token }, ip });
    expect(o.status).toBe(200);
    const ob = await body(o);
    expect(ob).toMatchObject({ name: "Nkem", role: "support", inviter: "Settle" });
    const res = await call("POST", "/v1/join/verify", { json: { token, challengeId: ob["challengeId"], response: fakePasskey("cred-nkem") }, ip });
    expect(res.status).toBe(200);
    const session = cookieOf(res);
    expect(session).toBeDefined();
    expect((await body(await call("GET", "/v1/me", { cookie: session ?? "" })))["name"]).toBe("Nkem");
    // Used: the same link is dead.
    expect((await body(await call("POST", "/v1/join/options", { json: { token }, ip })))["error"]["code"]).toBe("ADMIN_INVITE_INVALID");
    // No token, session or challenge reaches a log line, and the routes are logged by pattern only.
    const logged = lines.join("\n");
    for (const secret of [token, session ?? "", String(ob["challengeId"])]) expect(logged).not.toContain(secret);
    expect(logged).toContain('"route":"/v1/join/verify"');
  });

  it("there is no join route with the token in its path", async () => {
    expect((await call("GET", "/v1/join/abcdef")).status).toBe(404);
  });
});

describe("two services", () => {
  it("the customer app has no /v1/auth/options and the admin app has no customer routes", async () => {
    expect((await api.call("POST", "/v1/auth/options", { json: {} })).status).toBe(404);
    expect((await call("GET", "/v1/links")).status).toBe(404);
    expect((await call("POST", "/v1/auth/code", { json: { contact: "a@example.com" } })).status).toBe(404);
    expect((await call("GET", "/healthz")).status).toBe(200);
  });

  it("no logged line carries a session token", async () => {
    await seedAdmin({ email: "olu@settle.test", name: "Olu", role: "owner", cred: "cred-olu" });
    const { token } = await signIn("cred-olu");
    await call("GET", "/v1/me", { cookie: token });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(token);
  });
});
