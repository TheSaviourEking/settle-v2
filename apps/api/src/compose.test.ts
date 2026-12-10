import type { Env } from "@settle/config";
import { migrateFakes } from "@settle/persistence/fake-schema";
import { createLogger } from "@settle/observability";
import { sanctionsFixture, useTestDb } from "@settle/persistence/testing";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { compose, type Composed } from "./compose.js";
import { testEnv } from "./testing/harness.js";
import { HOSTS, providerFetch } from "./testing/providerFetch.js";

// Every connection compose opens goes through createDb: record the URLs it is handed.
const opened = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock("@settle/persistence", async (importOriginal) => {
  const m = await importOriginal<typeof import("@settle/persistence")>();
  return { ...m, createDb: (url: string, o?: { max?: number }) => (opened.urls.push(url), m.createDb(url, o)) };
});

const OWNER_URL = "postgres://owner:owner-secret@localhost:54329/never_used";
const APP_URL = "postgres://settle_app_login:app@localhost:54329/never_used";
const KEY = "t".repeat(32);
const quiet = createLogger({ service: "api", env: "ci", sink: () => {} });

// Synthetic credentials only; the escrow key pair is generated for this run.
const escrowKey = generateKeyPairSync("rsa", { modulusLength: 4096 }).publicKey;
const REAL: Record<string, string> = {
  PROVIDERS: "real",
  ENABLE_TEST_ROUTES: "false",
  ONSWITCH_BASE_URL: `https://${HOSTS.wallet}`,
  ONSWITCH_API_KEY: "live_synthetic_test_key",
  EVM_RPC_BASE: `https://${HOSTS.rpc}/v2/synthetic`,
  PUBLIC_API_URL: "https://api.settle.test",
  BASE_START_BLOCK: "1000",
  ESCROW_PUBLIC_KEY_PEM: Buffer.from(escrowKey.export({ type: "spki", format: "pem" }).toString()).toString("base64"),
  ESCROW_KEY_ID: `sha256:${createHash("sha256").update(escrowKey.export({ type: "spki", format: "der" })).digest("hex")}`,
  OFFRAMP_FEE_RECIPIENT: "0x00000000000000000000000000000000000fee12",
  ALCHEMY_NOTIFY_TOKEN: "synthetic-notify-token",
  ALCHEMY_WEBHOOK_ID: "wh_synthetic",
  ALCHEMY_SIGNING_KEY: "synthetic-signing-key",
  EMAIL_PROVIDER: "zeptomail",
  EMAIL_FALLBACK: "ses",
  SMS_PROVIDER: "brevo",
  ZEPTOMAIL_TOKEN: "synthetic-zepto-token",
  ZEPTOMAIL_HOST: HOSTS.zepto,
  ZEPTOMAIL_FROM_EMAIL: "no-reply@settle.test",
  SES_ACCESS_KEY_ID: "AKIASYNTHETIC",
  SES_SECRET_ACCESS_KEY: "synthetic-secret",
  SES_FROM_EMAIL: "no-reply@settle.test",
  BREVO_API_KEY: "synthetic-brevo-key",
  NOT_ME_TOKEN_SECRET: "synthetic-not-me-token-secret-0123456789",
};
const PROD = { ...REAL, SETTLE_ENV: "production", NODE_ENV: "production" };
/** Synthetic identity provider keys: with both, identity checks and person screening are real. */
const KYC = { KYC_API_KEY: "synthetic-kyc-secret-key", KYC_APP_ID: "synthetic-kyc-app-id" };

const t = useTestDb();
/** handleNotFound's body: what an unregistered path answers. */
const NOT_FOUND_BODY = { error: { code: "NOT_FOUND", message: "Not found" } };
const realEnv = (over: Record<string, string> = {}): Env => testEnv(t.ownerUrl, { ...REAL, ...over });

beforeAll(async () => {
  await migrateFakes(t.ownerUrl);
});
// Nothing in this file may reach the network: only the injected fetch answers.
beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("real network access in a compose test")));
});
afterAll(() => {
  vi.unstubAllGlobals();
});

async function withComposed(env: Env, fn: (c: Composed, calls: ReturnType<typeof providerFetch>["calls"]) => Promise<void>): Promise<void> {
  const p = providerFetch();
  const c = await compose(env, { db: t.db, logger: quiet, fetch: p.fetch });
  try {
    await fn(c, p.calls);
  } finally {
    await c.close();
  }
}

const req = (c: Composed, method: "GET" | "POST", path: string, o: { json?: unknown; headers?: Record<string, string> } = {}) =>
  c.app.request(path, {
    method,
    headers: {
      "x-forwarded-for": "203.0.113.9",
      ...(method === "POST" ? { origin: "http://localhost:3000" } : {}),
      ...(o.json !== undefined ? { "content-type": "application/json" } : {}),
      ...o.headers,
    },
    ...(o.json !== undefined ? { body: JSON.stringify(o.json) } : {}),
  });

describe("compose with PROVIDERS=real", () => {
  it("composes with PROVIDERS=real and every capability is the real adapter", async () => {
    await withComposed(realEnv(), async (c, calls) => {
      expect(c.services.fakes).toBeUndefined();
      expect(c.services.payable).toEqual([{ chain: "base", asset: "USDC" }]);

      // Banks: the wallet provider's directory, with our service key.
      const banks = await req(c, "GET", "/v1/banks");
      expect(banks.status).toBe(200);
      const inst = calls.find((x) => x.host === HOSTS.wallet && x.path === "/institution");
      expect(inst?.headers.get("x-service-key")).toBe(REAL["ONSWITCH_API_KEY"]);

      // Email: the primary sender; SMS: the SMS sender. Neither falls back.
      expect((await req(c, "POST", "/v1/auth/code", { json: { contact: "ada@example.com" } })).status).toBe(200);
      expect(calls.filter((x) => x.host === HOSTS.zepto).map((x) => `${x.method} ${x.path}`)).toEqual(["POST /v1.1/email"]);
      expect((await req(c, "POST", "/v1/auth/code", { json: { contact: "+2348000000000" } })).status).toBe(200);
      expect(calls.filter((x) => x.host === HOSTS.brevo).map((x) => `${x.method} ${x.path}`)).toEqual(["POST /v3/transactionalSMS/sms"]);

      // The chain webhook route is registered (signature-gated), and no test surface exists.
      expect((await req(c, "POST", "/v1/hooks/alchemy", { json: {}, headers: { "x-alchemy-signature": "00" } })).status).toBe(401);
      expect((await req(c, "GET", "/v1/_test/last-code?contact=ada@example.com")).status).toBe(404);
    });
  });

  it("the kyc decide test route is absent when PROVIDERS=real", async () => {
    for (const e of [realEnv(), { ...realEnv(), enableTestRoutes: true, testRoutesKey: KEY }]) {
      await withComposed(e, async (c) => {
        const body = { json: { checkId: "0192f0a0-0000-7000-8000-0000000000d1", decision: "approve" } };
        expect((await req(c, "POST", "/v1/_test/kyc/decide", body)).status).toBe(404);
        expect((await req(c, "POST", "/v1/_test/kyc/decide", { ...body, headers: { "x-settle-test-key": KEY } })).status).toBe(404);
      });
    }
  });

  it("the freeze test route is absent when PROVIDERS=real", async () => {
    // A real user, so a live route would answer 204: the generic not-found body proves the route is absent.
    await t.owner`insert into users (id, username, display_name) values ('0192f0a0-0000-7000-8000-0000000000f2', 'ada', 'Ada')`;
    for (const e of [realEnv(), { ...realEnv(), enableTestRoutes: true, testRoutesKey: KEY }]) {
      await withComposed(e, async (c) => {
        const body = { json: { username: "ada" } };
        for (const res of [await req(c, "POST", "/v1/_test/users/frozen", body), await req(c, "POST", "/v1/_test/users/frozen", { ...body, headers: { "x-settle-test-key": KEY } })]) {
          expect(res.status).toBe(404);
          expect(await res.json()).toEqual(NOT_FOUND_BODY);
        }
      });
    }
    expect(await t.owner`select frozen_at from users where username = 'ada'`).toEqual([{ frozen_at: null }]);
  });

  it("the real-mode composition root screens addresses against the sanctions list", async () => {
    await withComposed(realEnv(), async (c) => {
      expect(c.services.screening.manifest.provider).toBe("sanctions-list");
      expect(await c.services.screening.screenAddress({ chain: "base", address: `0x${"ab".repeat(20)}` })).toEqual({ kind: "unknown", evidence: "sanctions list empty" });
    });
  });

  it("the fake api wires kyc and the real api wires unconfigured kyc", async () => {
    await withComposed(realEnv(), async (c) => {
      expect(c.services.kyc.manifest.provider).toBe("unconfigured");
      expect((await c.services.kyc.lookupId({ kind: "bvn", number: "22222222201" })).kind).toBe("unknown");
      expect((await c.services.screening.screenPerson({ name: { first: "A", middle: null, last: "B" }, dob: null, country: "NG" })).kind).toBe("unknown");
    });
    await withComposed(realEnv({ PROVIDERS: "fake", EMAIL_PROVIDER: "fake", EMAIL_FALLBACK: "none", SMS_PROVIDER: "fake" }), async (c) => {
      expect(c.services.kyc.manifest.provider).toBe("fake");
      expect(c.services.fakes?.kyc).toBeDefined();
      expect(await c.services.screening.screenPerson({ name: { first: "A", middle: null, last: "B" }, dob: null, country: "NG" })).toEqual({ kind: "ok", value: { result: "clear" } });
    });
  });

  it("with the kyc keys, kyc and person screening come from the identity provider, and screenAddress still comes from the sanctions list", async () => {
    await withComposed(realEnv(KYC), async (c, calls) => {
      expect(c.services.kyc.manifest).toEqual({ provider: "dojah", idKinds: ["nin"], confirmKinds: ["bvn"], documents: true, documentNames: false });
      expect(await c.services.kyc.lookupId({ kind: "nin", number: "12345678901" })).toEqual({ kind: "ok", value: { name: { first: "Ada", middle: null, last: "Okafor" }, dob: "1990-01-01" } });
      expect(await c.services.screening.screenPerson({ name: { first: "Ada", middle: null, last: "Okafor" }, dob: null, country: "NG" })).toEqual({ kind: "ok", value: { result: "clear" } });
      expect(c.services.screening.manifest.provider).toBe("sanctions-list");
      expect(await c.services.screening.screenAddress({ chain: "base", address: `0x${"ab".repeat(20)}` })).toEqual({ kind: "unknown", evidence: "sanctions list empty" });
      // Both identity calls carried the account's key and app id; the address screen never went to the vendor.
      const kyc = calls.filter((x) => x.host === HOSTS.kyc);
      expect(kyc.map((x) => `${x.method} ${x.path}`)).toEqual(["GET /api/v1/kyc/nin", "POST /api/v2/aml/screening"]);
      for (const x of kyc) expect([x.headers.get("authorization"), x.headers.get("appid")]).toEqual([KYC.KYC_API_KEY, KYC.KYC_APP_ID]);
    });
  });

  it("without both kyc keys, identity checks stay unconfigured and one boot line says so, with no key value", async () => {
    for (const keys of [{}, { KYC_API_KEY: KYC.KYC_API_KEY }, { KYC_APP_ID: KYC.KYC_APP_ID }]) {
      const lines: string[] = [];
      const logger = createLogger({ service: "api", env: "ci", sink: (l) => lines.push(l) });
      const c = await compose(realEnv(keys), { db: t.db, logger, fetch: providerFetch().fetch });
      try {
        expect(c.services.kyc.manifest.provider).toBe("unconfigured");
        expect((await c.services.screening.screenPerson({ name: { first: "Ada", middle: null, last: "Okafor" }, dob: null, country: "NG" })).kind).toBe("unknown");
        expect(lines.filter((l) => JSON.parse(l).event === "kyc.unconfigured"), JSON.stringify(keys)).toHaveLength(1);
        expect(lines.join("\n")).not.toContain(KYC.KYC_API_KEY);
        expect(lines.join("\n")).not.toContain(KYC.KYC_APP_ID);
      } finally {
        await c.close();
      }
    }
    const lines: string[] = [];
    const c = await compose(realEnv(KYC), { db: t.db, logger: createLogger({ service: "api", env: "ci", sink: (l) => lines.push(l) }), fetch: providerFetch().fetch });
    await c.close();
    expect(lines.filter((l) => JSON.parse(l).event === "kyc.unconfigured")).toEqual([]);
  });

  it("fails closed when real-provider config is missing, even if loadEnv was bypassed", async () => {
    const env = realEnv();
    for (const broken of [{ escrow: undefined }, { onswitchApiKey: undefined }, { alchemy: undefined }, { evmRpcBase: undefined }]) {
      await expect(compose({ ...env, ...broken }, { db: t.db, logger: quiet }), JSON.stringify(Object.keys(broken))).rejects.toThrow(/PROVIDERS=real/);
    }
  });

  it("refuses a missing, malformed or fake OFFRAMP_FEE_RECIPIENT with PROVIDERS=real, even if loadEnv was bypassed", async () => {
    const env = realEnv();
    for (const offrampFeeRecipient of ["", "0x123", "0x000000000000000000000000000000000000fee1"]) {
      await expect(compose({ ...env, offrampFeeRecipient }, { db: t.db, logger: quiet }), offrampFeeRecipient).rejects.toThrow(/OFFRAMP_FEE_RECIPIENT/);
    }
  });

  it("refuses a missing or loopback PUBLIC_API_URL: no localhost callback url reaches wallet creation", async () => {
    const env = realEnv();
    for (const publicApiUrl of ["", "http://localhost:4000", "http://127.0.0.1:4000", "http://[::1]:4000", "http://localhost/api"]) {
      await expect(compose({ ...env, publicApiUrl }, { db: t.db, logger: quiet }), publicApiUrl).rejects.toThrow(/PUBLIC_API_URL/);
    }
  });

  it("refuses fake email or sms with PROVIDERS=real, even if loadEnv was bypassed", async () => {
    const env = realEnv();
    await expect(compose({ ...env, email: { primary: "fake", fallback: "none" } }, { db: t.db, logger: quiet })).rejects.toThrow(/EMAIL_PROVIDER=fake/);
    await expect(compose({ ...env, sms: "fake" }, { db: t.db, logger: quiet })).rejects.toThrow(/SMS_PROVIDER=fake/);
  });

  it("EMAIL_FALLBACK equal to EMAIL_PROVIDER never reaches the router, even if loadEnv was bypassed", async () => {
    const env = realEnv();
    await expect(compose({ ...env, email: { primary: "zeptomail", fallback: "zeptomail" } }, { db: t.db, logger: quiet })).rejects.toThrow(/EMAIL_FALLBACK/);
  });
});

describe("offramp wiring", () => {
  it("uses the OnSwitch offramp with PROVIDERS=real and the fake offramp otherwise", async () => {
    await withComposed(realEnv(), async (c) => {
      expect(c.services.offramp.manifest.provider).toBe("onswitch");
    });
    await withComposed(testEnv(t.ownerUrl), async (c) => {
      expect(c.services.offramp.manifest.provider).toBe("fake");
    });
  });

  it("SETTLE_ENV=production refuses the fake offramp, even if loadEnv was bypassed", async () => {
    const env = testEnv(t.ownerUrl, PROD);
    await expect(compose({ ...env, providers: "fake" }, { db: t.db, logger: quiet })).rejects.toThrow(/PROVIDERS=fake/);
  });
});

describe("production gates", () => {
  it("SETTLE_ENV=production refuses PROVIDERS=fake at compose, even if loadEnv was bypassed", async () => {
    const env = testEnv(t.ownerUrl, PROD);
    await expect(compose({ ...env, providers: "fake" }, { db: t.db, logger: quiet })).rejects.toThrow(/PROVIDERS=fake/);
    await expect(compose({ ...env, providers: "fake", enableTestRoutes: true }, { db: t.db, logger: quiet })).rejects.toThrow(/PROVIDERS=fake/);
  });

  it("SETTLE_ENV=production refuses a missing or short NOT_ME_TOKEN_SECRET at compose, even if loadEnv was bypassed", async () => {
    const env = testEnv(t.ownerUrl, PROD);
    for (const notMeTokenSecret of [undefined, "", "x".repeat(31)]) {
      await expect(compose({ ...env, notMeTokenSecret }, { db: t.db, logger: quiet })).rejects.toThrow(/NOT_ME_TOKEN_SECRET/);
    }
  });

  it("refuses to start when NOT_ME_TOKEN_SECRET differs from the one another process started with (M4)", async () => {
    const env = realEnv();
    await withComposed(env, async () => {});
    // A restart with the same secret starts; a different one refuses, naming only the variable.
    await withComposed(env, async () => {});
    const other = "another-not-me-token-secret-0123456789";
    const err = await compose({ ...env, notMeTokenSecret: other }, { db: t.db, logger: quiet }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/NOT_ME_TOKEN_SECRET differs/);
    expect(err?.message).not.toContain(other);
    expect(err?.message).not.toContain(REAL.NOT_ME_TOKEN_SECRET);
  });

  it("SETTLE_ENV=production refuses fake or none email and sms at compose, even if loadEnv was bypassed", async () => {
    const env = testEnv(t.ownerUrl, PROD);
    for (const v of ["fake", "none"] as const) {
      await expect(compose({ ...env, email: { primary: v, fallback: "ses" } }, { db: t.db, logger: quiet }), `email ${v}`).rejects.toThrow(/EMAIL_PROVIDER/);
      await expect(compose({ ...env, sms: v }, { db: t.db, logger: quiet }), `sms ${v}`).rejects.toThrow(/SMS_PROVIDER/);
    }
  });

  it("test routes are not registered in production", async () => {
    const env = testEnv(t.ownerUrl, PROD);
    // Even with the flag forced on past loadEnv, production has no test surface.
    for (const e of [env, { ...env, enableTestRoutes: true, testRoutesKey: KEY }]) {
      await withComposed(e, async (c) => {
        for (const path of ["/v1/_test/last-code?contact=ada@example.com", "/v1/_debug/ip"]) {
          expect((await req(c, "GET", path)).status, path).toBe(404);
          expect((await req(c, "GET", path, { headers: { "x-settle-test-key": KEY } })).status, path).toBe(404);
        }
        expect((await req(c, "POST", "/v1/_test/chain/emit", { json: {} })).status).toBe(404);
        const flags = { json: { payoutsPaused: true } };
        expect((await req(c, "POST", "/v1/_test/config/flags", flags)).status).toBe(404);
        expect((await req(c, "POST", "/v1/_test/config/flags", { ...flags, headers: { "x-settle-test-key": KEY } })).status).toBe(404);
      });
    }
  });

  it("staging test routes need x-settle-test-key (404 without it, served with it)", async () => {
    const env = testEnv(t.ownerUrl, { SETTLE_ENV: "staging", TEST_ROUTES_KEY: KEY });
    await withComposed(env, async (c) => {
      expect((await req(c, "GET", "/v1/_debug/ip")).status).toBe(404);
      expect((await req(c, "GET", "/v1/_test/last-code?contact=ada@example.com")).status).toBe(404);
      expect((await req(c, "POST", "/v1/_test/config/flags", { json: { payoutsPaused: true } })).status).toBe(404);
      expect((await req(c, "GET", "/v1/_debug/ip", { headers: { "x-settle-test-key": "wrong" } })).status).toBe(404);
      const ok = await req(c, "GET", "/v1/_debug/ip", { headers: { "x-settle-test-key": KEY } });
      expect(ok.status).toBe(200);
    });
  });
});

describe("staging smoke sink", () => {
  const stagingFake = (over: Record<string, string> = {}): Env =>
    testEnv(t.ownerUrl, {
      SETTLE_ENV: "staging", TEST_ROUTES_KEY: KEY, EMAIL_PROVIDER: "zeptomail", EMAIL_FALLBACK: "none",
      ZEPTOMAIL_TOKEN: "synthetic-zepto-token", ZEPTOMAIL_HOST: HOSTS.zepto, ZEPTOMAIL_FROM_EMAIL: "no-reply@settle.test", ...over,
    });
  const sendCode = (c: Composed, contact: string) => req(c, "POST", "/v1/auth/code", { json: { contact } });
  const lastCode = (c: Composed, contact: string) =>
    req(c, "GET", `/v1/_test/last-code?contact=${encodeURIComponent(contact)}`, { headers: { "x-settle-test-key": KEY } });

  it("a smoke recipient lands in the fake store and never reaches a real provider; a normal one the reverse", async () => {
    await withComposed(stagingFake(), async (c, calls) => {
      const smoke = `smoke-${Date.now()}@smoke.settle.test`;
      expect((await sendCode(c, smoke)).status).toBe(200);
      expect((await lastCode(c, smoke)).status).toBe(200);
      expect(calls.filter((x) => x.host === HOSTS.zepto)).toHaveLength(0);

      const normal = `ada-${Date.now()}@example.com`;
      expect((await sendCode(c, normal)).status).toBe(200);
      expect(calls.filter((x) => x.host === HOSTS.zepto)).toHaveLength(1);
      expect((await lastCode(c, normal)).status).toBe(404); // never in the fake store
    });
  });
  // Production never enables the sink: smokeSinkEnabled is false there (unit-tested in @settle/application),
  // and compose already refuses PROVIDERS=fake and test routes in production ("production gates").
});

describe("wiring", () => {
  it("the chain webhook route exists only when ALCHEMY_* is set", async () => {
    const without = testEnv(t.ownerUrl, { ALCHEMY_NOTIFY_TOKEN: "", ALCHEMY_WEBHOOK_ID: "", ALCHEMY_SIGNING_KEY: "" });
    expect(without.alchemy).toBeUndefined();
    await withComposed(without, async (c) => {
      expect((await req(c, "POST", "/v1/hooks/alchemy", { json: {}, headers: { "x-alchemy-signature": "00" } })).status).toBe(404);
    });
  });

  it("compose never connects as the owner", async () => {
    for (const over of [{}, REAL]) {
      opened.urls.length = 0;
      // No not-me secret: its boot check would query APP_URL, which is never a real database here.
      const env = { ...testEnv(t.ownerUrl, over), databaseUrl: OWNER_URL, databaseAppUrl: APP_URL, notMeTokenSecret: undefined };
      const c = await compose(env, { logger: quiet, fetch: providerFetch().fetch });
      await c.close();
      expect(opened.urls).toEqual([APP_URL]);
    }
  });
});

describe("real providers: identity checks and the sanctions list", () => {
  const SEED = [
    ["fee_schedule", '{"cashoutFeeBps": 80}'],
    ["limit_tiers", '{"tiers": {"1": {"dailyUsd": "200.00", "perTxUsd": "200.00", "inDailyUsd": "1000.00"}, "2": {"dailyUsd": "2000.00", "perTxUsd": "2000.00", "inDailyUsd": "10000.00"}, "3": {"dailyUsd": "10000.00", "perTxUsd": "10000.00", "inDailyUsd": "50000.00"}}}'],
    ["risk_settings", '{"driftToleranceBps": 50, "quoteTtlSeconds": 60, "depositGraceSeconds": 1800, "fundingStaleSeconds": 120, "slowNoticeSeconds": 120, "minCashoutUsd": "1.00", "sendFeeBufferBps": 15000, "sendFeeMinUsd": "0.10", "minSendUsd": "1.00", "sendStaleSeconds": 120, "sendResolveSeconds": 86400, "withdrawCoolingOffSeconds": 86400, "recoveryHoldSeconds": 86400, "recoveryAttemptSeconds": 1800, "notMeTokenTtlSeconds": 2592000, "bvnMinConfidence": 90, "sanctionsMinAddresses": 1000, "sanctionsMaxDropPct": 20}'],
    ["feature_flags", '{"payoutsPaused": false, "offrampFromAccount": false, "sendsPaused": false, "withdrawalsEnabled": true, "tier2Enabled": true, "tier3Enabled": false, "recoveryEnabled": true, "tier2RequiresBvn": true}'],
  ] as const;
  const LISTED = "0x983a81ca6FB1e441266D2FbcB7D8E530AC2E05A2";
  // EIP-55 test vectors: valid checksums, not on the list.
  const UNLISTED = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const UNLISTED_2 = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";

  /** A user (Tier 2 unless told) with a live session, made directly: real providers have no fake sign-in. Returns the bearer token. */
  async function signedIn(c: Composed, tier: 1 | 2 = 2): Promise<string> {
    for (const [kind, value] of SEED) {
      await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values (${kind}, 1, ${value}::jsonb, '1970-01-01', 'seed', 'seed')`;
    }
    const userId = "0192f0a0-0000-7000-8000-0000000000c7";
    await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${userId}, 'ada', 'Ada', 'ready', ${tier})`;
    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    await c.services.uow.run((r) => r.identity.createSession({ userId, tokenSha256: createHash("sha256").update(token).digest("hex"), userAgent: "test", now, expiresAt: new Date(now.getTime() + 3_600_000) }));
    return token;
  }
  const check = (c: Composed, token: string, address: string) =>
    req(c, "POST", "/v1/withdraw-addresses/check", { json: { address }, headers: { authorization: `Bearer ${token}` } });
  const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string; message: string } }).error;

  it("real providers without a kyc vendor answer VERIFICATION_UNAVAILABLE and never raise a tier", async () => {
    await withComposed(realEnv(), async (c, calls) => {
      const token = await signedIn(c, 1);
      const auth = { authorization: `Bearer ${token}` };
      // No vendor is chosen: the page offers no ID kind to verify.
      const view = await req(c, "GET", "/v1/verify", { headers: auth });
      expect(view.status).toBe(200);
      expect(await view.json()).toMatchObject({ tier: 1, idKinds: [] });
      // A Tier 2 try fails closed: no answer, nothing spent, nothing stored, no tier.
      const tried = await req(c, "POST", "/v1/verify/id", { json: { nin: "12345678902", bvn: "22345678901" }, headers: auth });
      expect(tried.status).toBe(503);
      expect((await errorOf(tried)).code).toBe("VERIFICATION_UNAVAILABLE");
      expect(await t.owner`select tier from users where username = 'ada'`).toEqual([{ tier: 1 }]);
      expect(await t.owner`select 1 from identity_checks`).toEqual([]);
      expect(await t.owner`select 1 from verified_ids`).toEqual([]);
      expect(await t.owner`select 1 from users_kyc`).toEqual([]);
      expect(calls).toEqual([]);
    });
  });

  it("real providers refuse a withdrawal address while the sanctions list is empty", async () => {
    await withComposed(realEnv(), async (c) => {
      const token = await signedIn(c);
      const res = await check(c, token, UNLISTED);
      expect(res.status).toBe(503);
      expect(await errorOf(res)).toEqual({ code: "SCREENING_UNAVAILABLE", message: "We can't check this right now. Nothing was saved." });
      expect(await t.owner`select id from withdraw_addresses`).toEqual([]);
    });
  });

  it("real providers block a listed address and pass an unlisted one once the list is loaded", async () => {
    await withComposed(realEnv(), async (c) => {
      const token = await signedIn(c);
      const rows = [...sanctionsFixture(), { address: LISTED.toLowerCase(), symbols: ["ETH", "USDT"], sdnUids: [45314] }];
      await t.uow.run((r) => r.sanctions.replaceList(rows, { lastModified: "Mon, 07 Dec 2026 15:02:11 GMT", digest: null, publishDate: "12/07/2026" }, { address: rows.length, evm: rows.length }));
      const blocked = await check(c, token, LISTED);
      expect([blocked.status, (await errorOf(blocked)).code]).toEqual([422, "ADDRESS_BLOCKED"]);
      // A clear screen: the address is stored pending its code.
      const clear = await check(c, token, UNLISTED);
      expect(clear.status).toBe(200);
      expect(await clear.json()).toMatchObject({ pendingId: expect.any(String) });
      // A list not confirmed for over 48 h fails closed again.
      await t.owner`update sanctions_list_state set loaded_at = now() - interval '49 hours', checked_at = now() - interval '48 hours 1 minute'`;
      const stale = await check(c, token, UNLISTED_2);
      expect([stale.status, (await errorOf(stale)).code]).toEqual([503, "SCREENING_UNAVAILABLE"]);
    });
  });
});

describe("feature-flag overlay wiring", () => {
  const SEED = [
    ["fee_schedule", '{"cashoutFeeBps": 80}'],
    ["limit_tiers", '{"tiers": {"1": {"dailyUsd": "200.00", "perTxUsd": "200.00", "inDailyUsd": "1000.00"}, "2": {"dailyUsd": "2000.00", "perTxUsd": "2000.00", "inDailyUsd": "10000.00"}, "3": {"dailyUsd": "10000.00", "perTxUsd": "10000.00", "inDailyUsd": "50000.00"}}}'],
    ["risk_settings", '{"driftToleranceBps": 50, "quoteTtlSeconds": 60, "depositGraceSeconds": 1800, "fundingStaleSeconds": 120, "slowNoticeSeconds": 120, "minCashoutUsd": "1.00", "sendFeeBufferBps": 15000, "sendFeeMinUsd": "0.10", "minSendUsd": "1.00", "sendStaleSeconds": 120, "sendResolveSeconds": 86400, "withdrawCoolingOffSeconds": 86400, "recoveryHoldSeconds": 86400, "recoveryAttemptSeconds": 1800, "notMeTokenTtlSeconds": 2592000, "bvnMinConfidence": 90, "sanctionsMinAddresses": 1000, "sanctionsMaxDropPct": 20}'],
    ["feature_flags", '{"payoutsPaused": false, "offrampFromAccount": false, "sendsPaused": false, "withdrawalsEnabled": false, "tier2Enabled": true, "tier3Enabled": false, "recoveryEnabled": true, "tier2RequiresBvn": true}'],
  ] as const;
  const paused = async (c: Composed): Promise<boolean> => (await c.services.uow.run((r) => r.config.effective("feature_flags", new Date()))).value.payoutsPaused;

  it("only the fake composition reads the overlay; the real one never wires it", async () => {
    for (const [kind, value] of SEED) {
      await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason) values (${kind}, 1, ${value}::jsonb, '1970-01-01', 'seed', 'seed')`;
    }
    await t.owner`insert into fake.kv (ns, key, value) values ('config-overlay', 'feature_flags', '{"payoutsPaused": true}'::jsonb)`;
    try {
      await withComposed(testEnv(t.ownerUrl), async (c) => expect(await paused(c)).toBe(true));
      await withComposed(realEnv(), async (c) => {
        expect(c.services.fakes).toBeUndefined();
        expect(await paused(c)).toBe(false);
      });
    } finally {
      // The fake store is not truncated between tests.
      await t.owner`delete from fake.kv where ns = 'config-overlay' and key = 'feature_flags'`;
    }
  });
});

describe("compose alerting", () => {
  it("the api composes its logger through alertingLogger", async () => {
    const messages: string[] = [];
    const reporter = { capture: () => {}, message: (event: string) => void messages.push(event) };
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const c = await compose(testEnv(t.ownerUrl), { db: t.db, reporter });
    try {
      c.services.logger?.error("recon.run_degraded", { reason: "x" });
      c.services.logger?.error("not.an.alert", {});
      expect(messages).toEqual(["recon.run_degraded"]);
    } finally {
      out.mockRestore();
      await c.close();
    }
  });
});
