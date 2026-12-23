import { FixedClock } from "@settle/fakes";
import { migrateFakes } from "@settle/persistence/fake-schema";
import { loadEnv, type Env } from "@settle/config";
import { useTestDb, type TestDb } from "@settle/persistence/testing";
import { provisionWallet } from "@settle/application";
import { createHmac } from "node:crypto";
import { createLogger } from "@settle/observability";
import type { Logger } from "@settle/ports";
import { beforeAll } from "vitest";
import { compose, type Composed } from "../compose.js";

export const ORIGIN = "http://localhost:3000";
export const SERVICE_KEY = "test-onswitch-service-key";
export const ALCHEMY_KEY = "test-alchemy-signing-key";
export const HOOK_SECRET = "chain-hook-secret-0123456789";

export function testEnv(ownerUrl: string, over: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: "test",
    SETTLE_ENV: "ci",
    EMAIL_PROVIDER: "fake",
    SMS_PROVIDER: "fake",
    PROVIDERS: "fake",
    DATABASE_URL: ownerUrl,
    DATABASE_APP_URL: "postgres://unused:unused@localhost:1/unused",
    CODE_PEPPER: "p".repeat(32),
    WEB_ORIGIN: ORIGIN,
    ONSWITCH_API_KEY: SERVICE_KEY,
    CHAIN_HOOK_SECRET: HOOK_SECRET,
    // Synthetic: registers /v1/hooks/alchemy exactly as production config does.
    ALCHEMY_NOTIFY_TOKEN: "test-alchemy-notify-token",
    ALCHEMY_WEBHOOK_ID: "wh_test",
    ALCHEMY_SIGNING_KEY: ALCHEMY_KEY,
    // Required on staging and production; harmless elsewhere.
    PII_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`,
    PII_KEY_CURRENT: "test",
    TRUST_PROXY: "true",
    ENABLE_TEST_ROUTES: "true",
    ...over,
  });
}

export type CallOpts = {
  json?: unknown;
  body?: string | Uint8Array;
  headers?: Record<string, string>;
  /** settle_session cookie value. */
  cookie?: string;
  bearer?: string;
  /** Default: the web origin on non-GET. `null` sends none. */
  origin?: string | null;
  /** Default: a fixed documentation address. `null` sends no x-forwarded-for. */
  ip?: string | null;
};

export type Api = {
  t: TestDb;
  readonly composed: Composed;
  call(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, o?: CallOpts): Promise<Response>;
};

export function useApi(
  over: Record<string, string> = {},
  opts: { clock?: FixedClock; log?: (message: string, err: unknown) => void; logger?: Logger } = {},
): Api {
  const t = useTestDb();
  let composed: Composed | undefined;
  beforeAll(async () => {
    // What `migrate --with-fakes` does in dev, e2e and fake-provider staging: compose never does.
    await migrateFakes(t.ownerUrl);
    composed = await compose(testEnv(t.ownerUrl, over), { db: t.db, ...(opts.clock ? { clock: opts.clock } : {}), ...(opts.log ? { log: opts.log } : {}),
      // Tests stay quiet unless they pass a logger to inspect.
      logger: opts.logger ?? createLogger({ service: "api", env: "ci", sink: () => {} }) });
  });
  const get = (): Composed => {
    if (!composed) throw new Error("useApi() is only available inside tests");
    return composed;
  };
  return {
    t,
    get composed() {
      return get();
    },
    call(method, path, o = {}) {
      const headers = new Headers(o.headers);
      if (o.json !== undefined) headers.set("content-type", "application/json");
      if (o.cookie) headers.set("cookie", `settle_session=${o.cookie}`);
      if (o.bearer) headers.set("authorization", `Bearer ${o.bearer}`);
      const origin = o.origin === undefined ? (method === "GET" ? null : ORIGIN) : o.origin;
      if (origin !== null) headers.set("origin", origin);
      const ip = o.ip === undefined ? "203.0.113.7" : o.ip;
      if (ip !== null) headers.set("x-forwarded-for", ip);
      const body = o.json !== undefined ? JSON.stringify(o.json) : o.body;
      return Promise.resolve(get().app.request(path, { method, headers, ...(body !== undefined ? { body } : {}) }));
    },
  };
}

export const sign = (body: string | Uint8Array, key = SERVICE_KEY): string =>
  createHmac("sha256", key).update(body).digest("hex");

let ipCounter = 0;
/** A fresh documentation-range address, so tests never share per-IP rate buckets. */
export const freshIp = (): string => `198.51.100.${(ipCounter++ % 250) + 1}`;

export const cookieOf = (res: Response): string | undefined =>
  /settle_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];

export async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

/** A live signup ticket for a fresh contact (what a visitor holds while signing up). */
export async function signupTicket(api: Api, email = `t${Math.random().toString(36).slice(2)}@example.com`): Promise<string> {
  const ip = freshIp();
  await api.call("POST", "/v1/auth/code", { json: { contact: email }, ip });
  const code = await api.composed.services.fakes?.notifier.lastCode(email);
  const v = await json(await api.call("POST", "/v1/auth/verify", { json: { contact: email, code }, ip }));
  if (v["kind"] !== "signup") throw new Error("expected signup ticket");
  return String(v["ticket"]);
}

export type User = { token: string; userId: string; username: string; email: string };

/** The full public flow: code -> verify -> signup. Returns the session token (never read from a body on web). */
export async function signUpUser(api: Api, username: string, email = `${username}@example.com`, accountNumber = "0123456789"): Promise<User> {
  const ip = freshIp();
  const sent = await api.call("POST", "/v1/auth/code", { json: { contact: email }, ip });
  if (sent.status !== 200) throw new Error(`code failed ${sent.status}`);
  const code = await api.composed.services.fakes?.notifier.lastCode(email);
  if (!code) throw new Error("no code sent");
  const verified = await json(await api.call("POST", "/v1/auth/verify", { json: { contact: email, code }, ip }));
  if (verified["kind"] !== "signup") throw new Error("expected signup ticket");
  const res = await api.call("POST", "/v1/signup", {
    json: { ticket: verified["ticket"], username, bankCode: "058", accountNumber },
    ip,
  });
  const token = cookieOf(res);
  if (res.status !== 200 || !token) throw new Error(`signup failed ${res.status}`);
  // The response carries no user id; tests read it from the database.
  const [row] = await api.t.owner<{ id: string }[]>`select id from users where username = ${username}`;
  if (!row) throw new Error("signed-up user not found");
  return { token, userId: row.id, username, email };
}

/** Provisions the user's fake wallet (the worker's job in production) and returns its base address. */
export async function giveWallet(api: Api, userId: string): Promise<string> {
  const s = api.composed.services;
  const f = s.fakes;
  if (!f) throw new Error("fakes not wired");
  await provisionWallet({ uow: s.uow, clock: s.clock, wallet: f.wallet, vault: f.vault, payable: s.payable }, userId);
  const [row] = await api.t.owner<{ address: string }[]>`select address from wallet_addresses where user_id = ${userId}`;
  if (!row) throw new Error("no wallet address");
  return row.address;
}
