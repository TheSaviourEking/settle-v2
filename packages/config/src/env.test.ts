import { createECDH, createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadAdminEnv, loadEnv, loadPiiEnv } from "./env.js";

function escrowFixture(bits: number) {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const der = publicKey.export({ type: "spki", format: "der" });
  return { pem, b64: Buffer.from(pem).toString("base64"), keyId: `sha256:${createHash("sha256").update(der).digest("hex")}` };
}
const escrow = escrowFixture(4096);
const weakEscrow = escrowFixture(2048);

type Src = Record<string, string | undefined>;
const base: Src = {
  NODE_ENV: "development",
  SETTLE_ENV: "local",
  PROVIDERS: "fake",
  EMAIL_PROVIDER: "fake",
  SMS_PROVIDER: "fake",
  DATABASE_URL: "postgres://o:o@localhost:5432/settle",
  DATABASE_APP_URL: "postgres://a:a@localhost:5432/settle",
  CODE_PEPPER: "p".repeat(32),
  WEB_ORIGIN: "http://localhost:3000/",
  CHAIN_HOOK_SECRET: "h".repeat(24),
};
const real: Src = {
  ONSWITCH_API_KEY: "live_abc",
  EVM_RPC_BASE: "https://rpc.example/base",
  ESCROW_PUBLIC_KEY_PEM: escrow.b64,
  ESCROW_KEY_ID: escrow.keyId,
  ALCHEMY_NOTIFY_TOKEN: "n",
  ALCHEMY_WEBHOOK_ID: "w",
  ALCHEMY_SIGNING_KEY: "s",
  PUBLIC_API_URL: "https://settleme.cash/api/",
  BASE_START_BLOCK: "23000000",
  OFFRAMP_FEE_RECIPIENT: "0x00000000000000000000000000000000000fee12",
};
const prod: Src = {
  ...base,
  ...real,
  NODE_ENV: "production",
  SETTLE_ENV: "production",
  TRUST_PROXY: "true",
  PROVIDERS: "real",
  EMAIL_PROVIDER: "zeptomail",
  EMAIL_FALLBACK: "ses",
  SMS_PROVIDER: "brevo",
  PII_KEYS: `k1:${Buffer.alloc(32, 7).toString("base64")}`,
  PII_KEY_CURRENT: "k1",
  ZEPTOMAIL_TOKEN: "zt",
  ZEPTOMAIL_FROM_EMAIL: "no-reply@settleme.cash",
  SES_ACCESS_KEY_ID: "ak",
  SES_SECRET_ACCESS_KEY: "sk",
  SES_FROM_EMAIL: "no-reply@settleme.cash",
  BREVO_API_KEY: "bk",
  WEB_ORIGIN: "https://settleme.cash",
  NOT_ME_TOKEN_SECRET: "n".repeat(32),
};
const staging: Src = { ...prod, SETTLE_ENV: "staging", ONSWITCH_STAGING_ACCOUNT: "true" };
const without = (src: Src, ...keys: string[]): Src => ({ ...src, ...Object.fromEntries(keys.map((k) => [k, undefined])) });
const key32 = (n: number) => Buffer.alloc(32, n).toString("base64");

describe("loadEnv basics", () => {
  it("parses a local environment with defaults", () => {
    const e = loadEnv(base);
    expect(e).toMatchObject({
      providers: "fake", nodeEnv: "development", settleEnv: "local", apiPort: 4000, trustProxy: false, baseStartBlock: 1n,
      baseScanMaxBlocks: 10000n, email: { primary: "fake", fallback: "none" }, sms: "fake",
      testRoutesKey: undefined, escrow: undefined, ses: undefined, zeptomail: undefined, brevo: undefined, alchemy: undefined, sentryDsn: undefined,
    });
    expect(e.webOrigin).toBe("http://localhost:3000");
    expect(e.siteOrigin).toBe("http://localhost:3000"); // one address serves both unless SITE_ORIGIN says otherwise
  });
  it("reads the public site's own address", () => {
    const e = loadEnv({ ...base, WEB_ORIGIN: "https://app.settleme.cash", SITE_ORIGIN: "https://settleme.cash/" });
    expect([e.webOrigin, e.siteOrigin]).toEqual(["https://app.settleme.cash", "https://settleme.cash"]);
    expect(() => loadEnv({ ...base, SITE_ORIGIN: "settleme.cash" })).toThrow(/SITE_ORIGIN/);
  });
  it("parses TRUST_PROXY and BASE_START_BLOCK", () => {
    const e = loadEnv({ ...base, TRUST_PROXY: "true", BASE_START_BLOCK: "12345678901234567890" });
    expect(e.trustProxy).toBe(true);
    expect(e.baseStartBlock).toBe(12345678901234567890n);
    expect(() => loadEnv({ ...base, TRUST_PROXY: "yes" })).toThrow();
    expect(() => loadEnv({ ...base, BASE_START_BLOCK: "-1" })).toThrow();
  });
  it("BASE_START_BLOCK is at least 1: block 0 is never a deploy block", () => {
    expect(() => loadEnv({ ...base, BASE_START_BLOCK: "0" })).toThrow(/BASE_START_BLOCK/);
    expect(loadEnv({ ...base, BASE_START_BLOCK: "1" }).baseStartBlock).toBe(1n);
  });
  it("fails fast on missing or weak values", () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_APP_URL/);
    expect(() => loadEnv({ ...base, CODE_PEPPER: "short" })).toThrow(/CODE_PEPPER/);
    expect(() => loadEnv({ ...base, CHAIN_HOOK_SECRET: "" })).toThrow(/CHAIN_HOOK_SECRET/);
    expect(() => loadEnv({ ...base, PROVIDERS: "maybe" })).toThrow(/PROVIDERS/);
  });
  it("NODE_ENV, SETTLE_ENV, EMAIL_PROVIDER and SMS_PROVIDER have no default", () => {
    for (const k of ["NODE_ENV", "SETTLE_ENV", "EMAIL_PROVIDER", "SMS_PROVIDER"]) {
      expect(() => loadEnv(without(base, k)), k).toThrow(new RegExp(k));
    }
  });
  it("BASE_START_BLOCK defaults to 1 only on fakes: PROVIDERS=real requires it (the deploy block), still at least 1", () => {
    expect(loadEnv(without(base, "BASE_START_BLOCK")).baseStartBlock).toBe(1n);
    expect(() => loadEnv(without(prod, "BASE_START_BLOCK"))).toThrow(/BASE_START_BLOCK: required when PROVIDERS=real/);
    expect(() => loadEnv({ ...prod, BASE_START_BLOCK: "" })).toThrow(/BASE_START_BLOCK/);
    expect(() => loadEnv({ ...prod, BASE_START_BLOCK: "0" })).toThrow(/BASE_START_BLOCK/);
    expect(loadEnv(prod).baseStartBlock).toBe(23000000n);
  });
  it("PUBLIC_API_PREFIX is the browser-facing path of /v1: /api/v1 by default, starting with / and with no trailing slash", () => {
    expect(loadEnv(base).publicApiPrefix).toBe("/api/v1");
    expect(loadEnv({ ...base, PUBLIC_API_PREFIX: "/settle/api/v1" }).publicApiPrefix).toBe("/settle/api/v1");
    for (const bad of ["api/v1", "/api/v1/", "/", "/api//v1", "/api/v1;x", "/api v1", "https://x/api/v1"]) {
      expect(() => loadEnv({ ...base, PUBLIC_API_PREFIX: bad }), bad).toThrow(/PUBLIC_API_PREFIX/);
    }
  });
  it("PUBLIC_API_URL keeps its path (Caddy serves the api under /api) and drops only trailing slashes", () => {
    expect(loadEnv({ ...prod, PUBLIC_API_URL: "https://v2.settleme.cash/api" }).publicApiUrl).toBe("https://v2.settleme.cash/api");
    expect(loadEnv({ ...prod, PUBLIC_API_URL: "https://v2.settleme.cash/api//" }).publicApiUrl).toBe("https://v2.settleme.cash/api");
    expect(loadEnv({ ...prod, PUBLIC_API_URL: "https://api.settleme.cash/" }).publicApiUrl).toBe("https://api.settleme.cash");
    // A query or fragment would end up in the middle of every callback URL built from it.
    for (const bad of ["https://v2.settleme.cash/api?x=1", "https://v2.settleme.cash/api#x"]) {
      expect(() => loadEnv({ ...prod, PUBLIC_API_URL: bad }), bad).toThrow(/PUBLIC_API_URL/);
    }
    expect(loadEnv(base).publicApiUrl).toBe("http://localhost:4000");
  });
  it("an optional key left empty (KEY= in a compose env file copied from the example) takes its default", () => {
    const blanks = ["EMAIL_FALLBACK", "API_PORT", "WORKER_HEALTH_PORT", "ONSWITCH_BASE_URL", "BASE_SCAN_MAX_BLOCKS", "ENABLE_TEST_ROUTES",
      "SES_REGION", "SES_FROM_NAME", "SES_CONFIGURATION_SET", "ZEPTOMAIL_HOST", "ZEPTOMAIL_FROM_NAME", "BREVO_FROM_NAME", "BREVO_SMS_SENDER", "SENTRY_DSN"];
    const e = loadEnv({ ...prod, ...Object.fromEntries(blanks.map((k) => [k, ""])) });
    expect(e).toMatchObject({ email: { primary: "zeptomail", fallback: "none" }, apiPort: 4000, workerHealthPort: 4100, onswitchBaseUrl: "https://api.onswitch.xyz", baseScanMaxBlocks: 10000n, enableTestRoutes: false, sentryDsn: undefined });
    expect(e.zeptomail).toMatchObject({ host: "api.zeptomail.com", fromName: "Settle" });
    expect(e.brevo).toMatchObject({ fromName: "Settle", smsSender: "Settle" });
    expect(loadEnv({ ...prod, EMAIL_FALLBACK: "ses", SES_REGION: "", SES_FROM_NAME: "" }).ses).toMatchObject({ region: "eu-west-1", fromName: "Settle", configurationSet: undefined });
  });
  it("BASE_SCAN_MAX_BLOCKS parses to a bigint", () => {
    expect(loadEnv({ ...base, BASE_SCAN_MAX_BLOCKS: "500" }).baseScanMaxBlocks).toBe(500n);
  });
  it("DATABASE_URL (the owner connection) is never required by the api or worker, even on fakes", () => {
    // Only the migrator uses it; `migrate --with-fakes` creates the fake schema.
    expect(loadEnv(without(base, "DATABASE_URL")).databaseUrl).toBeUndefined();
    expect(loadEnv(without(prod, "DATABASE_URL")).databaseUrl).toBeUndefined();
  });
});

describe("fail-closed gates", () => {
  it("SETTLE_ENV=production refuses PROVIDERS=fake", () => {
    expect(() => loadEnv({ ...prod, PROVIDERS: "fake" })).toThrow(/PROVIDERS/);
  });
  it("SETTLE_ENV=production refuses fake or none email and sms", () => {
    for (const v of ["fake", "none"]) {
      expect(() => loadEnv({ ...prod, EMAIL_PROVIDER: v }), `email ${v}`).toThrow(/EMAIL_PROVIDER/);
      expect(() => loadEnv({ ...prod, SMS_PROVIDER: v }), `sms ${v}`).toThrow(/SMS_PROVIDER/);
    }
  });
  it("SETTLE_ENV=production refuses ENABLE_TEST_ROUTES", () => {
    expect(() => loadEnv({ ...prod, ENABLE_TEST_ROUTES: "true" })).toThrow(/ENABLE_TEST_ROUTES/);
  });
  it("staging and production require TRUST_PROXY=true (the api is always behind Caddy)", () => {
    for (const src of [prod, staging]) {
      expect(() => loadEnv({ ...src, TRUST_PROXY: "false" }), String(src["SETTLE_ENV"])).toThrow(/TRUST_PROXY/);
      expect(() => loadEnv(without(src, "TRUST_PROXY")), String(src["SETTLE_ENV"])).toThrow(/TRUST_PROXY/);
      expect(loadEnv(src).trustProxy).toBe(true);
    }
    expect(loadEnv({ ...base, TRUST_PROXY: "false" }).trustProxy).toBe(false);
  });
  it("staging test routes need a TEST_ROUTES_KEY of at least 32 characters", () => {
    expect(() => loadEnv({ ...staging, ENABLE_TEST_ROUTES: "true", TEST_ROUTES_KEY: "short" })).toThrow(/TEST_ROUTES_KEY/);
    expect(() => loadEnv({ ...staging, ENABLE_TEST_ROUTES: "true" })).toThrow(/TEST_ROUTES_KEY/);
    expect(loadEnv({ ...staging, ENABLE_TEST_ROUTES: "true", TEST_ROUTES_KEY: "k".repeat(32) }).testRoutesKey).toBe("k".repeat(32));
  });
  it("a sandbox OnSwitch key is refused in every SETTLE_ENV", () => {
    for (const SETTLE_ENV of ["local", "ci", "staging", "production"]) {
      expect(() => loadEnv({ ...prod, SETTLE_ENV, ONSWITCH_STAGING_ACCOUNT: "true", ONSWITCH_API_KEY: "sandbox_x" }), SETTLE_ENV).toThrow(/ONSWITCH_API_KEY/);
    }
    expect(() => loadEnv({ ...base, ONSWITCH_API_KEY: "sandbox_x" })).toThrow(/ONSWITCH_API_KEY/);
  });
  it("OFFRAMP_FEE_RECIPIENT: required with PROVIDERS=real, 0x plus 40 hex, a fixed default on fakes", () => {
    expect(loadEnv(without(base, "OFFRAMP_FEE_RECIPIENT")).offrampFeeRecipient).toBe("0x000000000000000000000000000000000000fee1");
    expect(loadEnv(prod).offrampFeeRecipient).toBe("0x00000000000000000000000000000000000fee12");
    expect(() => loadEnv(without(prod, "OFFRAMP_FEE_RECIPIENT"))).toThrow(/OFFRAMP_FEE_RECIPIENT: required when PROVIDERS=real/);
    expect(() => loadEnv({ ...prod, OFFRAMP_FEE_RECIPIENT: "" })).toThrow(/OFFRAMP_FEE_RECIPIENT: required when PROVIDERS=real/);
    for (const bad of ["0x123", "00000000000000000000000000000000000fee12", "0x0000000000000000000000000000000000fee12g", `0x${"a".repeat(41)}`]) {
      expect(() => loadEnv({ ...prod, OFFRAMP_FEE_RECIPIENT: bad }), bad).toThrow(/OFFRAMP_FEE_RECIPIENT: must be 0x followed by 40 hex/);
      expect(() => loadEnv({ ...base, OFFRAMP_FEE_RECIPIENT: bad }), bad).toThrow(/OFFRAMP_FEE_RECIPIENT/);
    }
  });
  it("PROVIDERS=real names every missing variable in one error", () => {
    const names = ["ONSWITCH_API_KEY", "EVM_RPC_BASE", "ESCROW_PUBLIC_KEY_PEM", "ESCROW_KEY_ID", "ALCHEMY_NOTIFY_TOKEN", "ALCHEMY_WEBHOOK_ID", "ALCHEMY_SIGNING_KEY", "PUBLIC_API_URL", "BASE_START_BLOCK", "OFFRAMP_FEE_RECIPIENT"];
    let msg = "";
    try {
      loadEnv(without(prod, ...names));
    } catch (e) {
      msg = (e as Error).message;
    }
    for (const n of names) expect(msg, n).toContain(n);
  });
  it("staging with real providers needs ONSWITCH_STAGING_ACCOUNT=true", () => {
    expect(() => loadEnv(without(staging, "ONSWITCH_STAGING_ACCOUNT"))).toThrow(/ONSWITCH_STAGING_ACCOUNT/);
    expect(() => loadEnv({ ...staging, ONSWITCH_STAGING_ACCOUNT: "false" })).toThrow(/ONSWITCH_STAGING_ACCOUNT/);
  });
});

describe("per-capability providers", () => {
  it("zeptomail needs its token and from address", () => {
    let msg = "";
    try {
      loadEnv(without(prod, "ZEPTOMAIL_TOKEN", "ZEPTOMAIL_FROM_EMAIL"));
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("ZEPTOMAIL_TOKEN");
    expect(msg).toContain("ZEPTOMAIL_FROM_EMAIL");
  });
  it("ses as primary or fallback needs its credentials and from address", () => {
    for (const k of ["SES_ACCESS_KEY_ID", "SES_SECRET_ACCESS_KEY", "SES_FROM_EMAIL"]) {
      expect(() => loadEnv(without(prod, k)), `fallback ${k}`).toThrow(new RegExp(k));
      expect(() => loadEnv(without({ ...prod, EMAIL_PROVIDER: "ses", EMAIL_FALLBACK: "none" }, k)), `primary ${k}`).toThrow(new RegExp(k));
    }
  });
  it("brevo as primary or fallback email needs its key and from address", () => {
    const b = { ...prod, EMAIL_PROVIDER: "brevo", EMAIL_FALLBACK: "ses" };
    expect(() => loadEnv(without(b, "BREVO_FROM_EMAIL"))).toThrow(/BREVO_FROM_EMAIL/);
    expect(() => loadEnv(without({ ...b, BREVO_FROM_EMAIL: "a@b.co" }, "BREVO_API_KEY"))).toThrow(/BREVO_API_KEY/);
    const f = { ...prod, EMAIL_PROVIDER: "ses", EMAIL_FALLBACK: "brevo" };
    expect(() => loadEnv(without(f, "BREVO_FROM_EMAIL"))).toThrow(/BREVO_FROM_EMAIL/);
  });
  it("SMS_PROVIDER=brevo needs BREVO_API_KEY", () => {
    expect(() => loadEnv(without(prod, "BREVO_API_KEY"))).toThrow(/BREVO_API_KEY/);
  });
  it("EMAIL_FALLBACK must differ from EMAIL_PROVIDER", () => {
    expect(() => loadEnv({ ...prod, EMAIL_FALLBACK: "zeptomail" })).toThrow(/EMAIL_FALLBACK/);
  });
  it("PROVIDERS=real refuses fake email or sms (the fake schema does not exist there)", () => {
    expect(() => loadEnv({ ...staging, EMAIL_PROVIDER: "fake", EMAIL_FALLBACK: "none" })).toThrow(/EMAIL_PROVIDER/);
    expect(() => loadEnv({ ...staging, SMS_PROVIDER: "fake" })).toThrow(/SMS_PROVIDER/);
    expect(loadEnv({ ...staging, SMS_PROVIDER: "none" }).sms).toBe("none");
  });
  it("staging may run fake providers with real email and sms", () => {
    const e = loadEnv({ ...staging, PROVIDERS: "fake" });
    expect(e).toMatchObject({ settleEnv: "staging", providers: "fake", email: { primary: "zeptomail", fallback: "ses" }, sms: "brevo" });
  });
});

describe("escrow and PII keys", () => {
  it("ESCROW_KEY_ID must match the PEM's fingerprint", () => {
    expect(() => loadEnv({ ...prod, ESCROW_KEY_ID: `sha256:${"0".repeat(64)}` })).toThrow(/ESCROW_KEY_ID/);
  });
  it("ESCROW_PUBLIC_KEY_PEM must be an RSA public key of at least 4096 bits", () => {
    expect(() => loadEnv({ ...prod, ESCROW_PUBLIC_KEY_PEM: weakEscrow.b64, ESCROW_KEY_ID: weakEscrow.keyId })).toThrow(/ESCROW_PUBLIC_KEY_PEM/);
    expect(() => loadEnv({ ...prod, ESCROW_PUBLIC_KEY_PEM: Buffer.from("not a pem").toString("base64") })).toThrow(/ESCROW_PUBLIC_KEY_PEM/);
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const ec = Buffer.from(publicKey.export({ type: "spki", format: "pem" }).toString()).toString("base64");
    expect(() => loadEnv({ ...prod, ESCROW_PUBLIC_KEY_PEM: ec })).toThrow(/ESCROW_PUBLIC_KEY_PEM/);
  });
  it("returns the escrow PEM decoded", () => {
    expect(loadEnv(prod).escrow).toEqual({ publicKeyPem: escrow.pem, keyId: escrow.keyId });
  });
  it("PII_KEYS entries decode to 32 bytes and PII_KEY_CURRENT is one of them", () => {
    expect(() => loadEnv({ ...base, PII_KEYS: `k1:${Buffer.alloc(16).toString("base64")}`, PII_KEY_CURRENT: "k1" })).toThrow(/PII_KEYS/);
    expect(() => loadEnv({ ...base, PII_KEYS: `k1:${key32(1)}`, PII_KEY_CURRENT: "k2" })).toThrow(/PII_KEY_CURRENT/);
    expect(() => loadEnv({ ...base, PII_KEYS: `k1:${key32(1)}` })).toThrow(/PII_KEY_CURRENT/);
    const e = loadEnv({ ...base, PII_KEYS: `k1:${key32(1)},k2:${key32(2)}`, PII_KEY_CURRENT: "k2" });
    expect(e.piiKeys.current).toBe("k2");
    expect(e.piiKeys.keys["k1"]).toEqual(Buffer.alloc(32, 1));
    expect(e.piiKeys.order).toEqual(["k1", "k2"]);
  });
  it("keeps PII_KEYS order even for integer-like ids (the blind index uses the first)", () => {
    const e = loadEnv({ ...base, PII_KEYS: `2:${key32(2)},1:${key32(1)}`, PII_KEY_CURRENT: "1" });
    expect(e.piiKeys.order).toEqual(["2", "1"]);
  });
});

describe("loadPiiEnv (the ops CLI)", () => {
  it("reads SETTLE_ENV and the PII keys alone, as loadEnv parses them", () => {
    const e = loadPiiEnv({ SETTLE_ENV: "production", PII_KEYS: `k1:${key32(1)},k2:${key32(2)}`, PII_KEY_CURRENT: "k2" });
    expect(e.settleEnv).toBe("production");
    expect(e.piiKeys).toEqual({ current: "k2", keys: { k1: Buffer.alloc(32, 1), k2: Buffer.alloc(32, 2) }, order: ["k1", "k2"] });
    expect(loadPiiEnv({ SETTLE_ENV: "local" }).piiKeys).toEqual({ current: "", keys: {}, order: [] });
  });
  it("refuses a missing SETTLE_ENV, missing keys on staging or production, and bad keys, never echoing a key", () => {
    expect(() => loadPiiEnv({})).toThrow(/SETTLE_ENV/);
    expect(() => loadPiiEnv({ SETTLE_ENV: "production" })).toThrow(/PII_KEYS/);
    expect(() => loadPiiEnv({ SETTLE_ENV: "staging", PII_KEYS: `k1:${key32(1)}` })).toThrow(/PII_KEY_CURRENT/);
    const bad = Buffer.alloc(16, 9).toString("base64");
    let msg = "";
    try {
      loadPiiEnv({ SETTLE_ENV: "local", PII_KEYS: `k1:${bad}`, PII_KEY_CURRENT: "k1" });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/PII_KEYS/);
    expect(msg).not.toContain(bad);
  });
});

describe("NOT_ME_TOKEN_SECRET", () => {
  it("production config without NOT_ME_TOKEN_SECRET fails to load", () => {
    expect(() => loadEnv(without(prod, "NOT_ME_TOKEN_SECRET"))).toThrow(/NOT_ME_TOKEN_SECRET: required when SETTLE_ENV=production/);
    expect(() => loadEnv({ ...prod, NOT_ME_TOKEN_SECRET: "" })).toThrow(/NOT_ME_TOKEN_SECRET/);
  });
  it("is at least 32 bytes, and the error never echoes it", () => {
    const short = "s3cr3t-".repeat(4); // 28 bytes
    let msg = "";
    try {
      loadEnv({ ...prod, NOT_ME_TOKEN_SECRET: short });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/NOT_ME_TOKEN_SECRET: must be at least 32 bytes/);
    expect(msg).not.toContain(short);
    expect(() => loadEnv({ ...base, NOT_ME_TOKEN_SECRET: short })).toThrow(/NOT_ME_TOKEN_SECRET/);
    // Bytes, not characters: 16 two-byte characters are 32 bytes.
    expect(loadEnv({ ...prod, NOT_ME_TOKEN_SECRET: "é".repeat(16) }).notMeTokenSecret).toBe("é".repeat(16));
  });
  it("is optional outside production, where its absence turns recovery off", () => {
    for (const src of [base, { ...base, SETTLE_ENV: "ci" }, staging]) expect(loadEnv(without(src, "NOT_ME_TOKEN_SECRET")).notMeTokenSecret).toBeUndefined();
    expect(loadEnv(prod).notMeTokenSecret).toBe("n".repeat(32));
  });
});

describe("PII keys by environment", () => {
  it("are required (and named) on staging and production, even on fakes", () => {
    for (const src of [prod, staging, { ...staging, PROVIDERS: "fake" }]) {
      let msg = "";
      try {
        loadEnv(without(src, "PII_KEYS", "PII_KEY_CURRENT"));
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain("PII_KEYS");
      expect(msg).toContain("PII_KEY_CURRENT");
    }
  });
  it("stay optional on local and ci", () => {
    expect(loadEnv(base).piiKeys).toEqual({ current: "", keys: {}, order: [] });
  });
});

describe("happy paths", () => {
  it.each(["local", "ci"])("accepts %s on fakes", (SETTLE_ENV) => {
    expect(loadEnv({ ...base, SETTLE_ENV }).settleEnv).toBe(SETTLE_ENV);
  });
  it("accepts staging and production on real providers and normalises origins", () => {
    expect(loadEnv(staging)).toMatchObject({ settleEnv: "staging", providers: "real" });
    const e = loadEnv(prod);
    expect(e).toMatchObject({ settleEnv: "production", nodeEnv: "production", providers: "real", publicApiUrl: "https://settleme.cash/api" });
    expect(e.ses).toMatchObject({ region: "eu-west-1", fromName: "Settle", configurationSet: undefined });
    expect(e.zeptomail).toMatchObject({ host: "api.zeptomail.com", fromName: "Settle" });
    expect(e.brevo).toMatchObject({ apiKey: "bk", smsSender: "Settle" });
    expect(e.alchemy).toEqual({ notifyToken: "n", webhookId: "w", signingKey: "s" });
  });
  it("test routes are allowed in local and ci", () => {
    expect(loadEnv({ ...base, ENABLE_TEST_ROUTES: "true" }).enableTestRoutes).toBe(true);
    expect(loadEnv({ ...base, SETTLE_ENV: "ci", ENABLE_TEST_ROUTES: "true" }).enableTestRoutes).toBe(true);
  });
});

describe("identity provider keys", () => {
  it("both KYC_API_KEY and KYC_APP_ID configure identity checks", () => {
    expect(loadEnv({ ...prod, KYC_API_KEY: "kk", KYC_APP_ID: "app" }).kyc).toEqual({ apiKey: "kk", appId: "app" });
  });
  it("either one missing or empty leaves identity checks unconfigured, without refusing to boot", () => {
    for (const keys of [{}, { KYC_API_KEY: "kk" }, { KYC_APP_ID: "app" }, { KYC_API_KEY: "kk", KYC_APP_ID: "" }, { KYC_API_KEY: "", KYC_APP_ID: "" }]) {
      expect(loadEnv({ ...prod, ...keys }).kyc, JSON.stringify(keys)).toBeUndefined();
      expect(loadEnv({ ...base, ...keys }).kyc, JSON.stringify(keys)).toBeUndefined();
    }
  });
});

describe("push keys", () => {
  /** Fresh each run: no real private key is ever in the repository. */
  const pair = () => {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const priv = Buffer.alloc(32);
    ecdh.getPrivateKey().copy(priv, 32 - ecdh.getPrivateKey().length);
    return { publicKey: ecdh.getPublicKey("base64url"), privateKey: priv.toString("base64url") };
  };
  const a = pair();
  const all = { WEB_PUSH_PUBLIC_KEY: a.publicKey, WEB_PUSH_PRIVATE_KEY: a.privateKey, WEB_PUSH_SUBJECT: "mailto:help@settleme.cash" };

  it("all three configure push; none leaves it off", () => {
    expect(loadEnv({ ...prod, ...all }).webPush).toEqual({ ...a, subject: "mailto:help@settleme.cash" });
    expect(loadEnv(prod).webPush).toBeUndefined();
    expect(loadEnv({ ...base, WEB_PUSH_PUBLIC_KEY: "", WEB_PUSH_PRIVATE_KEY: "", WEB_PUSH_SUBJECT: "" }).webPush).toBeUndefined();
  });

  it("some but not all refuses to boot, naming the missing ones", () => {
    for (const key of Object.keys(all)) {
      expect(() => loadEnv(without({ ...prod, ...all }, key))).toThrow(new RegExp(`${key}: required`));
    }
  });

  it("refuses keys of the wrong shape or not a pair, and a subject that is no address, without repeating them", () => {
    const other = pair();
    for (const [key, value] of [
      ["WEB_PUSH_PUBLIC_KEY", "not-a-key"],
      ["WEB_PUSH_PRIVATE_KEY", "too-short"],
      ["WEB_PUSH_PRIVATE_KEY", other.privateKey],
      ["WEB_PUSH_PRIVATE_KEY", Buffer.alloc(32).toString("base64url")],
      ["WEB_PUSH_SUBJECT", "help@settleme.cash"],
      ["WEB_PUSH_SUBJECT", "http://settleme.cash"],
    ] as const) {
      let message = "";
      try {
        loadEnv({ ...prod, ...all, [key]: value });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, `${key}=${value}`).toContain(`${key}:`);
      expect(message).not.toContain(value);
    }
  });
});

describe("the admin service's environment (loadAdminEnv)", () => {
  const pii = { PII_KEYS: `k1:${Buffer.alloc(32, 1).toString("base64")}`, PII_KEY_CURRENT: "k1" };
  const admin: Src = {
    NODE_ENV: "production",
    SETTLE_ENV: "local",
    EMAIL_PROVIDER: "fake",
    DATABASE_ADMIN_URL: "postgres://settle_admin_login:x@localhost:5432/settle",
    ADMIN_ORIGIN: "https://admin.settle.test/",
    ADMIN_RP_ID: "admin.settle.test",
  };
  const stagingAdmin: Src = { ...admin, SETTLE_ENV: "staging", EMAIL_PROVIDER: "brevo", BREVO_API_KEY: "bk", BREVO_FROM_EMAIL: "x@settle.test", TRUST_PROXY: "true", ...pii };
  const errorOf = (f: () => unknown): string => {
    try {
      f();
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };

  it("loads its own keys, with port 4001 by default and the origin normalised", () => {
    const e = loadAdminEnv(admin);
    expect(e).toMatchObject({ settleEnv: "local", databaseAdminUrl: admin["DATABASE_ADMIN_URL"], adminOrigin: "https://admin.settle.test", adminRpId: "admin.settle.test", adminApiPort: 4001 });
    expect(loadAdminEnv({ ...admin, ADMIN_API_PORT: "4555" }).adminApiPort).toBe(4555);
    expect(loadAdminEnv(stagingAdmin).brevo).toMatchObject({ apiKey: "bk", fromEmail: "x@settle.test" });
  });

  it("takes the app's and the site's addresses for its emails, each the console's own when unset", () => {
    expect(loadAdminEnv(admin)).toMatchObject({ webOrigin: "https://admin.settle.test", siteOrigin: "https://admin.settle.test" });
    expect(loadAdminEnv({ ...admin, WEB_ORIGIN: "", SITE_ORIGIN: "" })).toMatchObject({ webOrigin: "https://admin.settle.test", siteOrigin: "https://admin.settle.test" });
    expect(loadAdminEnv({ ...admin, WEB_ORIGIN: "https://app.settle.test/", SITE_ORIGIN: "https://settle.test/x" })).toMatchObject({ webOrigin: "https://app.settle.test", siteOrigin: "https://settle.test" });
    expect(errorOf(() => loadAdminEnv({ ...admin, SITE_ORIGIN: "not a url" }))).toContain("SITE_ORIGIN");
  });

  it("the admin env refuses any DATABASE_APP_URL", () => {
    const msg = errorOf(() => loadAdminEnv({ ...admin, DATABASE_APP_URL: "postgres://settle_app_login:secret-pw@localhost/settle" }));
    expect(msg).toContain("DATABASE_APP_URL");
    expect(msg).not.toContain("secret-pw");
    expect(errorOf(() => loadAdminEnv({ ...admin, DATABASE_APP_URL: "" }))).toContain("DATABASE_APP_URL");
  });

  it("the customer api env schema has no admin database key", () => {
    const msg = errorOf(() => loadEnv({ ...base, DATABASE_ADMIN_URL: "postgres://settle_admin_login:secret-pw@localhost/settle" }));
    expect(msg).toContain("DATABASE_ADMIN_URL");
    expect(msg).not.toContain("secret-pw");
  });

  it("needs its database, origin and RP id, and the RP id is the origin's host exactly (D28)", () => {
    for (const k of ["DATABASE_ADMIN_URL", "ADMIN_ORIGIN", "ADMIN_RP_ID"]) expect(errorOf(() => loadAdminEnv(without(admin, k))), k).toContain(k);
    expect(errorOf(() => loadAdminEnv({ ...admin, ADMIN_RP_ID: "other.test" }))).toContain("ADMIN_RP_ID");
    // A parent domain would let any sibling host ask for these passkeys.
    expect(errorOf(() => loadAdminEnv({ ...admin, ADMIN_RP_ID: "settle.test" }))).toContain("ADMIN_RP_ID");
    expect(loadAdminEnv({ ...admin, ADMIN_ORIGIN: "https://admin.settle.test:8443" }).adminRpId).toBe("admin.settle.test");
  });

  it("requires the PII keys, TRUST_PROXY and an https origin on staging and production", () => {
    const noPii = errorOf(() => loadAdminEnv(without(stagingAdmin, "PII_KEYS", "PII_KEY_CURRENT")));
    expect(noPii).toContain("PII_KEYS");
    expect(noPii).toContain("PII_KEY_CURRENT");
    expect(errorOf(() => loadAdminEnv(without(stagingAdmin, "TRUST_PROXY")))).toContain("TRUST_PROXY");
    expect(errorOf(() => loadAdminEnv({ ...stagingAdmin, ADMIN_ORIGIN: "http://admin.settle.test" }))).toContain("ADMIN_ORIGIN");
    expect(loadAdminEnv(admin).piiKeys).toEqual({ current: "", keys: {}, order: [] });
  });

  it("checks the email routing like the api: production refuses fake and none, a sender needs its keys", () => {
    const prodAdmin = { ...stagingAdmin, SETTLE_ENV: "production" };
    expect(loadAdminEnv(prodAdmin).settleEnv).toBe("production");
    for (const p of ["fake", "none"]) expect(errorOf(() => loadAdminEnv({ ...prodAdmin, EMAIL_PROVIDER: p }))).toContain("EMAIL_PROVIDER");
    expect(errorOf(() => loadAdminEnv(without(stagingAdmin, "BREVO_API_KEY")))).toContain("BREVO_API_KEY");
    expect(errorOf(() => loadAdminEnv({ ...stagingAdmin, EMAIL_FALLBACK: "brevo" }))).toContain("EMAIL_FALLBACK");
  });
});
