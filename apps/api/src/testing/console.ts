import { loadAdminEnv } from "@settle/config";
import { newId, ok, type AdminRole, type Outcome } from "@settle/contracts";
import { createFakePasskeys, fakePasskey, FixedClock } from "@settle/fakes";
import { createLogger } from "@settle/observability";
import { beforeAll, beforeEach } from "vitest";
import { composeAdmin, type ComposedAdmin } from "../admin/compose.js";
import { useApi, type Api } from "./harness.js";

export const ADMIN_ORIGIN = "https://admin.settle.test";
export const ADMIN_RP_ID = "admin.settle.test";
/** The console's fixed time; the customer api keeps the real clock. */
export const CONSOLE_NOW = new Date("2026-12-10T10:00:00Z");

const RISK = { driftToleranceBps: 50, quoteTtlSeconds: 60, depositGraceSeconds: 1800, fundingStaleSeconds: 120, slowNoticeSeconds: 120, minCashoutUsd: "1.00", sendFeeBufferBps: 15000, sendFeeMinUsd: "0.10", minSendUsd: "1.00", sendStaleSeconds: 120, sendResolveSeconds: 86400, withdrawCoolingOffSeconds: 86400, recoveryHoldSeconds: 86400, recoveryAttemptSeconds: 1800, notMeTokenTtlSeconds: 2592000, bvnMinConfidence: 90, sanctionsMinAddresses: 1000, sanctionsMaxDropPct: 20 };
const CONFIG = [
  ["fee_schedule", { cashoutFeeBps: 80 }],
  ["limit_tiers", { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } }],
  ["risk_settings", RISK],
  ["feature_flags", { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: true, recoveryEnabled: true, tier2RequiresBvn: true }],
] as const;

export type Console = {
  api: Api;
  /** The admin app, composed on the api's database with the admin login. */
  readonly admin: ComposedAdmin;
  readonly clock: FixedClock;
  /** Every line the admin logger wrote in this test, parsed. */
  readonly logged: Array<Record<string, unknown>>;
  /** What the next invite email answers. */
  sendAnswers(result: Outcome<void>): void;
  /** An active admin of `role`, signed in (which opens a 5-minute sudo window). */
  signedIn(role: AdminRole): Promise<{ id: string; token: string }>;
  call(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, token: string, json?: unknown): Promise<Response>;
};

/**
 * The console's route tests: the customer api's harness (its database and app), the admin app on the same database,
 * the four config kinds seeded per test, fake passkeys and a fixed admin clock.
 */
export function useConsole(): Console {
  const api = useApi();
  const passkeys = createFakePasskeys();
  let admin: ComposedAdmin | undefined;
  let clock = new FixedClock(CONSOLE_NOW);
  let logged: Array<Record<string, unknown>> = [];
  let answer: Outcome<void> = ok(undefined);
  let ipN = 0;

  beforeAll(async () => {
    const env = loadAdminEnv({
      NODE_ENV: "test",
      SETTLE_ENV: "ci",
      EMAIL_PROVIDER: "fake",
      DATABASE_ADMIN_URL: "postgres://unused:unused@localhost:1/unused",
      ADMIN_ORIGIN,
      ADMIN_RP_ID,
      TRUST_PROXY: "true",
      // The api's keys (harness.ts): sealed values the api's uow writes open here too.
      PII_KEYS: `test:${Buffer.alloc(32, 1).toString("base64")}`,
      PII_KEY_CURRENT: "test",
    });
    admin = await composeAdmin(env, {
      db: api.t.adminDb,
      clock: { now: () => clock.now() },
      passkeys,
      notifier: { send: async () => answer },
      logger: createLogger({ service: "admin", env: "ci", sink: (l) => logged.push(JSON.parse(l) as Record<string, unknown>) }),
    });
  });

  beforeEach(async () => {
    clock = new FixedClock(CONSOLE_NOW);
    logged = [];
    answer = ok(undefined);
    for (const [kind, value] of CONFIG) {
      await api.t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values (${kind}, 1, ${api.t.owner.json(value as never)}, '1970-01-01', 'seed', 'test') on conflict do nothing`;
    }
  });

  const composed = (): ComposedAdmin => {
    if (!admin) throw new Error("useConsole() is only available inside tests");
    return admin;
  };

  const call: Console["call"] = (method, path, token, json) => {
    const headers = new Headers({ "x-forwarded-for": `198.51.100.${(ipN++ % 250) + 1}` });
    if (token) headers.set("cookie", `__Host-settle_admin=${token}`);
    if (method !== "GET") {
      headers.set("origin", ADMIN_ORIGIN);
      headers.set("x-settle-admin", "1");
    }
    if (json !== undefined) headers.set("content-type", "application/json");
    return Promise.resolve(composed().app.request(path, { method, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) }));
  };

  return {
    api,
    get admin() {
      return composed();
    },
    get clock() {
      return clock;
    },
    get logged() {
      return logged;
    },
    sendAnswers: (r) => {
      answer = r;
    },
    call,
    async signedIn(role) {
      const id = newId();
      const cred = `cred-${id}`;
      const reg = await passkeys.verifyRegistration({ response: fakePasskey(cred), challenge: "x", origin: ADMIN_ORIGIN, rpId: ADMIN_RP_ID });
      if (reg.kind !== "ok") throw new Error("seed");
      await api.t.adminUow.run(async (r) => {
        await r.admin.insertAdmin({ id, email: `${role}-${id}@settle.test`, name: `The ${role}`, role, status: "active", invitedBy: null, createdAt: CONSOLE_NOW });
        await r.admin.insertPasskey({ id: newId(), adminId: id, credentialId: cred, publicKey: reg.value.publicKey, signCount: 0, transports: [], attachment: "platform", name: "Laptop", createdAt: CONSOLE_NOW });
      });
      const opts = (await (await call("POST", "/v1/auth/options", "", {})).json()) as { challengeId: string };
      const res = await call("POST", "/v1/auth/verify", "", { challengeId: opts.challengeId, response: fakePasskey(cred) });
      const token = /__Host-settle_admin=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
      if (!token) throw new Error(`sign-in failed ${res.status}`);
      return { id, token };
    },
  };
}
