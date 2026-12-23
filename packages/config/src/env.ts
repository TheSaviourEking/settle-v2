import { createECDH, createHash, createPublicKey } from "node:crypto";
import { z } from "zod";

const empty = (v: unknown): unknown => (v === "" ? undefined : v);
const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const optStr = z.preprocess(empty, z.string().min(1).optional());
const optUrl = z.preprocess(empty, z.string().url().optional());
/** An empty value (`KEY=` in an env file copied from the example) means unset, so the default applies. */
const dflt = <T extends z.ZodTypeAny>(t: T) => z.preprocess(empty, t);

const SETTLE_ENVS = ["local", "ci", "staging", "production"] as const;
const EMAIL_PRIMARY = ["ses", "zeptomail", "brevo", "fake", "none"] as const;
const EMAIL_FALLBACKS = ["ses", "zeptomail", "brevo", "none"] as const;
const SMS_PROVIDERS = ["brevo", "fake", "none"] as const;

/** Escrow and PII keys parsed during validation, so loadEnv does not parse them a second time. */
const PARSED = new WeakMap<object, { escrow?: Escrow; pii?: Pii }>();

const base = z.object({
    /** Build mode only. Gates key off SETTLE_ENV, never this. No default. */
    NODE_ENV: z.enum(["development", "test", "production"]),
    /** The deployment. No default: an unset value must fail, never silently become non-production. */
    SETTLE_ENV: z.enum(SETTLE_ENVS),
    /** Wallet, banks, observer and watcher. */
    PROVIDERS: z.enum(["fake", "real"]),
    EMAIL_PROVIDER: z.enum(EMAIL_PRIMARY),
    EMAIL_FALLBACK: dflt(z.enum(EMAIL_FALLBACKS).default("none")),
    SMS_PROVIDER: z.enum(SMS_PROVIDERS),
    /** Owner connection: read only by the migrator (`migrate`, `--with-fakes`). The api and worker never need it. */
    DATABASE_URL: optUrl,
    /** App connection: a LOGIN role that is a member of settle_app. */
    DATABASE_APP_URL: z.string().url(),
    CODE_PEPPER: z.string().min(32, "must be at least 32 characters"),
    /** The customer app's address (`https://app.{host}`): sign-in lives here, so signed-in changes are accepted only from it. */
    WEB_ORIGIN: z.string().url(),
    /** The public site's address: landing page, payment links, receipts. Defaults to WEB_ORIGIN (one address for both). */
    SITE_ORIGIN: optUrl,
    /**
     * Public base URL of the api, path included (`https://{host}/api`: Caddy serves the api under /api), used
     * to build webhook callback URLs. Defaults to localhost unless PROVIDERS=real.
     */
    PUBLIC_API_URL: z.preprocess(
      empty,
      z
        .string()
        .url()
        .refine((v) => !/[?#]/.test(v), "must not carry a query string or fragment (callback paths are appended to it)")
        .optional(),
    ),
    /**
     * The browser-facing path of the api's `/v1` (default `/api/v1`): Caddy's `handle_path /api/*` (deploy/Caddyfile)
     * and the dev rewrite `/api/v1/:path*` (apps/web/next.config.ts) strip `/api` before the api sees a request.
     * Cookies scoped to a path (the recovery cookie, `${prefix}/recovery`) must use this path, or the browser
     * never sends them back. Starts with `/`, no trailing slash. Change all three together.
     */
    PUBLIC_API_PREFIX: dflt(
      z
        .string()
        .regex(/^(\/[A-Za-z0-9._~-]+)+$/, "must start with / and have no trailing slash, empty segment or other characters")
        .default("/api/v1"),
    ),
    /** The worker's internal health endpoint (compose healthcheck). Never publish it. */
    WORKER_HEALTH_PORT: dflt(z.coerce.number().int().min(1).max(65535).default(4100)),
    API_PORT: dflt(z.coerce.number().int().min(1).max(65535).default(4000)),
    EVM_RPC_BASE: optUrl,
    ONSWITCH_BASE_URL: dflt(z.string().url().default("https://api.onswitch.xyz")),
    ONSWITCH_API_KEY: optStr,
    /** Attestation that the OnSwitch key belongs to a separate staging account. */
    ONSWITCH_STAGING_ACCOUNT: optStr,
    /** Where the offramp provider sends Settle's cash-out fee. Required with PROVIDERS=real; fakes default to a fixed address. */
    OFFRAMP_FEE_RECIPIENT: optStr,
    CHAIN_HOOK_SECRET: z.string().min(16, "must be at least 16 characters"),
    /**
     * Derives the "It wasn't me" link token: base64url(HMAC-SHA256(secret, contact change id)). Never logged.
     * Required in production; anywhere else, leaving it unset turns account recovery off.
     */
    NOT_ME_TOKEN_SECRET: z.preprocess(empty, z.string().refine((v) => Buffer.byteLength(v, "utf8") >= 32, "must be at least 32 bytes").optional()),
    /**
     * First block the worker scans on a fresh database: the deploy block, so never 0. Required with
     * PROVIDERS=real (a default would scan from the chain's genesis); 1 on fakes.
     */
    BASE_START_BLOCK: z.preprocess(
      empty,
      z
        .string()
        .regex(/^\d+$/, "must be a whole number")
        .transform((v) => BigInt(v))
        .refine((v) => v >= 1n, "must be at least 1 (the deploy block)")
        .optional(),
    ),
    BASE_SCAN_MAX_BLOCKS: dflt(
      z
        .string()
        .regex(/^\d+$/, "must be a whole number")
        .default("10000")
        .transform((v) => BigInt(v))
        .refine((v) => v >= 1n, "must be at least 1"),
    ),
    /** Registers the fakes' HTTP surface (/_test/*). Needs PROVIDERS=fake; refused in production. */
    ENABLE_TEST_ROUTES: dflt(bool.default("false")),
    TEST_ROUTES_KEY: optStr,
    /** Trust the right-most x-forwarded-for entry. Only behind a proxy that sets it. */
    TRUST_PROXY: dflt(bool.default("false")),
    ESCROW_PUBLIC_KEY_PEM: optStr,
    ESCROW_KEY_ID: optStr,
    PII_KEYS: optStr,
    PII_KEY_CURRENT: optStr,
    SES_REGION: dflt(z.string().min(1).default("eu-west-1")),
    SES_ACCESS_KEY_ID: optStr,
    SES_SECRET_ACCESS_KEY: optStr,
    SES_FROM_EMAIL: optStr,
    SES_FROM_NAME: dflt(z.string().min(1).default("Settle")),
    SES_CONFIGURATION_SET: optStr,
    ZEPTOMAIL_TOKEN: optStr,
    ZEPTOMAIL_HOST: dflt(z.string().min(1).default("api.zeptomail.com")),
    ZEPTOMAIL_FROM_EMAIL: optStr,
    ZEPTOMAIL_FROM_NAME: dflt(z.string().min(1).default("Settle")),
    BREVO_API_KEY: optStr,
    BREVO_FROM_EMAIL: optStr,
    BREVO_FROM_NAME: dflt(z.string().min(1).default("Settle")),
    BREVO_SMS_SENDER: dflt(z.string().min(1).default("Settle")),
    ALCHEMY_NOTIFY_TOKEN: optStr,
    ALCHEMY_WEBHOOK_ID: optStr,
    ALCHEMY_SIGNING_KEY: optStr,
    /**
     * The identity provider (ID checks and person screening): the live secret key and app id. Both or neither:
     * either one unset leaves identity checks unconfigured (every check `unknown`, so no tier is raised). Never logged.
     */
    KYC_API_KEY: optStr,
    KYC_APP_ID: optStr,
    /**
     * Browser push (VAPID). All three or none; with none, push is off and the settings page hides it.
     * The public key is the uncompressed P-256 point and the private key its 32-byte scalar, both base64url
     * (`npx web-push generate-vapid-keys`); the subject is a `mailto:` or `https:` address push services can reach us on.
     * The private key is a secret: never logged.
     */
    WEB_PUSH_PUBLIC_KEY: optStr,
    WEB_PUSH_PRIVATE_KEY: optStr,
    WEB_PUSH_SUBJECT: optStr,
    SENTRY_DSN: optStr,
  });

const schema = base
  .superRefine((e, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    const prod = e.SETTLE_ENV === "production";
    const parsed: { escrow?: Escrow; pii?: Pii } = {};
    PARSED.set(e, parsed);
    const requireAll = (why: string, keys: ReadonlyArray<keyof typeof e>) => {
      for (const k of keys) if (e[k] === undefined) issue(k, `required ${why}`);
    };

    if (prod && e.PROVIDERS === "fake") issue("PROVIDERS", "PROVIDERS=fake is refused when SETTLE_ENV=production");
    if (prod && (e.EMAIL_PROVIDER === "fake" || e.EMAIL_PROVIDER === "none")) {
      issue("EMAIL_PROVIDER", `EMAIL_PROVIDER=${e.EMAIL_PROVIDER} is refused when SETTLE_ENV=production`);
    }
    if (prod && (e.SMS_PROVIDER === "fake" || e.SMS_PROVIDER === "none")) {
      issue("SMS_PROVIDER", `SMS_PROVIDER=${e.SMS_PROVIDER} is refused when SETTLE_ENV=production`);
    }
    if (prod) requireAll("when SETTLE_ENV=production", ["NOT_ME_TOKEN_SECRET"]);
    if (prod && e.ENABLE_TEST_ROUTES) issue("ENABLE_TEST_ROUTES", "ENABLE_TEST_ROUTES is refused when SETTLE_ENV=production");
    if (e.SETTLE_ENV === "staging" && e.ENABLE_TEST_ROUTES && (e.TEST_ROUTES_KEY?.length ?? 0) < 32) {
      issue("TEST_ROUTES_KEY", "required (at least 32 characters) for test routes on staging");
    }
    if ((prod || e.SETTLE_ENV === "staging") && !e.TRUST_PROXY) {
      issue("TRUST_PROXY", "must be true when SETTLE_ENV is staging or production: the api is always behind Caddy, and without it every client shares one rate-limit bucket");
    }
    if (e.ONSWITCH_API_KEY?.startsWith("sandbox_")) issue("ONSWITCH_API_KEY", "a sandbox key is refused in every environment");

    if (e.PROVIDERS === "real") {
      requireAll("when PROVIDERS=real", [
        "ONSWITCH_API_KEY", "EVM_RPC_BASE", "ESCROW_PUBLIC_KEY_PEM", "ESCROW_KEY_ID",
        "ALCHEMY_NOTIFY_TOKEN", "ALCHEMY_WEBHOOK_ID", "ALCHEMY_SIGNING_KEY", "PUBLIC_API_URL", "BASE_START_BLOCK", "OFFRAMP_FEE_RECIPIENT",
      ]);
      // The fake notifier keeps its state in the fake schema, which only `migrate --with-fakes` creates.
      if (e.EMAIL_PROVIDER === "fake") issue("EMAIL_PROVIDER", "EMAIL_PROVIDER=fake needs PROVIDERS=fake (the fake schema)");
      if (e.SMS_PROVIDER === "fake") issue("SMS_PROVIDER", "SMS_PROVIDER=fake needs PROVIDERS=fake (the fake schema)");
      if (e.SETTLE_ENV === "staging" && e.ONSWITCH_STAGING_ACCOUNT !== "true") {
        issue("ONSWITCH_STAGING_ACCOUNT", "must be true on staging with PROVIDERS=real: attests the OnSwitch key belongs to a separate staging account");
      }
    }

    if (e.OFFRAMP_FEE_RECIPIENT !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(e.OFFRAMP_FEE_RECIPIENT)) {
      issue("OFFRAMP_FEE_RECIPIENT", "must be 0x followed by 40 hex characters");
    }

    refineEmail(e, issue, requireAll);
    if (e.SMS_PROVIDER === "brevo") requireAll("when SMS_PROVIDER=brevo", ["BREVO_API_KEY"]);

    if (e.ESCROW_PUBLIC_KEY_PEM !== undefined) {
      const r = parseEscrow(e.ESCROW_PUBLIC_KEY_PEM, e.ESCROW_KEY_ID);
      if ("value" in r) parsed.escrow = r.value;
      else issue(r.path, r.error);
    } else if (e.ESCROW_KEY_ID !== undefined) {
      issue("ESCROW_PUBLIC_KEY_PEM", "required when ESCROW_KEY_ID is set");
    }

    refinePii(e, parsed, issue, requireAll);

    if (e.WEB_PUSH_PUBLIC_KEY !== undefined || e.WEB_PUSH_PRIVATE_KEY !== undefined || e.WEB_PUSH_SUBJECT !== undefined) {
      requireAll("when any WEB_PUSH_ setting is set", ["WEB_PUSH_PUBLIC_KEY", "WEB_PUSH_PRIVATE_KEY", "WEB_PUSH_SUBJECT"]);
      refineWebPush(e, issue);
    }
  });

type Issue = (path: string, message: string) => void;
type EmailKeys = Pick<z.infer<typeof base>, "EMAIL_PROVIDER" | "EMAIL_FALLBACK" | "ZEPTOMAIL_TOKEN" | "ZEPTOMAIL_FROM_EMAIL" | "SES_ACCESS_KEY_ID" | "SES_SECRET_ACCESS_KEY" | "SES_FROM_EMAIL" | "BREVO_API_KEY" | "BREVO_FROM_EMAIL">;

/** Email routing, the same for the api, the worker and the admin service: a fallback differs, a sender has its keys. */
function refineEmail<E extends EmailKeys>(e: E, issue: Issue, requireAll: (why: string, keys: ReadonlyArray<keyof E>) => void): void {
  if (e.EMAIL_FALLBACK !== "none" && e.EMAIL_FALLBACK === e.EMAIL_PROVIDER) {
    issue("EMAIL_FALLBACK", "must differ from EMAIL_PROVIDER");
  }
  const emailUses = (p: string) => e.EMAIL_PROVIDER === p || e.EMAIL_FALLBACK === p;
  if (emailUses("zeptomail")) requireAll("when ZeptoMail sends email", ["ZEPTOMAIL_TOKEN", "ZEPTOMAIL_FROM_EMAIL"]);
  if (emailUses("ses")) requireAll("when SES sends email", ["SES_ACCESS_KEY_ID", "SES_SECRET_ACCESS_KEY", "SES_FROM_EMAIL"]);
  if (emailUses("brevo")) requireAll("when Brevo sends email", ["BREVO_API_KEY", "BREVO_FROM_EMAIL"]);
}

type PiiSrc = Pick<z.infer<typeof base>, "SETTLE_ENV" | "PII_KEYS" | "PII_KEY_CURRENT">;

/** The PII keys: required on staging and production, parsed once into `parsed.pii`. */
function refinePii<E extends PiiSrc>(e: E, parsed: { pii?: Pii }, issue: Issue, requireAll: (why: string, keys: ReadonlyArray<keyof E>) => void): void {
  if (e.SETTLE_ENV === "staging" || e.SETTLE_ENV === "production") requireAll("when SETTLE_ENV is staging or production", ["PII_KEYS", "PII_KEY_CURRENT"]);
  if (e.PII_KEYS !== undefined || e.PII_KEY_CURRENT !== undefined) {
    const r = parsePiiKeys(e.PII_KEYS, e.PII_KEY_CURRENT);
    if ("value" in r) parsed.pii = r.value;
    else issue(r.path, r.error);
  }
}

/** The two keys must be one pair: a mismatch would have every push refused, long after boot. */
function refineWebPush(e: { WEB_PUSH_PUBLIC_KEY?: string | undefined; WEB_PUSH_PRIVATE_KEY?: string | undefined; WEB_PUSH_SUBJECT?: string | undefined }, issue: Issue): void {
  const publicKey = e.WEB_PUSH_PUBLIC_KEY;
  const privateKey = e.WEB_PUSH_PRIVATE_KEY;
  if (e.WEB_PUSH_SUBJECT !== undefined && !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(e.WEB_PUSH_SUBJECT)) {
    issue("WEB_PUSH_SUBJECT", "must be a mailto: or https: address");
  }
  if (publicKey !== undefined && !/^B[A-Za-z0-9_-]{86}$/.test(publicKey)) {
    issue("WEB_PUSH_PUBLIC_KEY", "must be an uncompressed P-256 public key in base64url (87 characters)");
    return;
  }
  if (privateKey !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(privateKey)) {
    issue("WEB_PUSH_PRIVATE_KEY", "must be a P-256 private key in base64url (43 characters)");
    return;
  }
  if (publicKey === undefined || privateKey === undefined) return;
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(privateKey, "base64url");
    if (ecdh.getPublicKey("base64url") === publicKey) return;
  } catch {
    // Not a scalar on the curve: the same answer as a wrong one.
  }
  issue("WEB_PUSH_PRIVATE_KEY", "does not belong to WEB_PUSH_PUBLIC_KEY");
}

/** What fakes use; never valid with PROVIDERS=real. */
export const FAKE_OFFRAMP_FEE_RECIPIENT = "0x000000000000000000000000000000000000fee1";

type Escrow = { publicKeyPem: string; keyId: string };

/** The escrow key is base64 of an RSA public key PEM (at least 4096 bits); the key id is sha256 of its SPKI DER. */
function parseEscrow(b64: string, keyId: string | undefined): { error?: undefined; value: Escrow } | { error: string; path: string } {
  const bad = (path: string, error: string) => ({ path, error });
  if (keyId === undefined) return bad("ESCROW_KEY_ID", "required with ESCROW_PUBLIC_KEY_PEM");
  const pem = Buffer.from(b64, "base64").toString("utf8");
  let key;
  try {
    key = createPublicKey(pem);
  } catch {
    return bad("ESCROW_PUBLIC_KEY_PEM", "must be base64 of a PEM public key");
  }
  if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 4096) {
    return bad("ESCROW_PUBLIC_KEY_PEM", "must be an RSA public key of at least 4096 bits");
  }
  const fingerprint = `sha256:${createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex")}`;
  if (keyId.toLowerCase() !== fingerprint) return bad("ESCROW_KEY_ID", "does not match the fingerprint of ESCROW_PUBLIC_KEY_PEM (sha256: + hex of the SPKI DER)");
  return { value: { publicKeyPem: pem, keyId: fingerprint } };
}

/** `order` is the key ids in PII_KEYS order (object key order is not insertion order for integer-like ids); the blind index uses the first. */
type Pii = { current: string; keys: Record<string, Buffer>; order: string[] };

function parsePiiKeys(raw: string | undefined, current: string | undefined): { error?: undefined; value: Pii } | { error: string; path: string } {
  if (raw === undefined) return { path: "PII_KEYS", error: "required when PII_KEY_CURRENT is set" };
  const keys: Record<string, Buffer> = {};
  const order: string[] = [];
  for (const entry of raw.split(",")) {
    const i = entry.indexOf(":");
    const id = i < 0 ? "" : entry.slice(0, i).trim();
    const b64 = i < 0 ? "" : entry.slice(i + 1).trim();
    const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(b64) ? Buffer.from(b64, "base64") : Buffer.alloc(0);
    if (!id || bytes.length !== 32) return { path: "PII_KEYS", error: "each entry must be id:base64 and decode to 32 bytes" };
    if (id.includes(".")) return { path: "PII_KEYS", error: 'key ids must not contain "."' };
    if (Object.hasOwn(keys, id)) return { path: "PII_KEYS", error: `duplicate key id ${id}` };
    keys[id] = bytes;
    order.push(id);
  }
  if (current === undefined || !Object.hasOwn(keys, current)) return { path: "PII_KEY_CURRENT", error: "required and must be one of the ids in PII_KEYS" };
  return { value: { current, keys, order } };
}

export type Env = {
  /** Build mode only. Production gates use settleEnv. */
  nodeEnv: "development" | "test" | "production";
  settleEnv: (typeof SETTLE_ENVS)[number];
  providers: "fake" | "real";
  email: { primary: (typeof EMAIL_PRIMARY)[number]; fallback: (typeof EMAIL_FALLBACKS)[number] };
  sms: (typeof SMS_PROVIDERS)[number];
  databaseUrl: string | undefined;
  databaseAppUrl: string;
  codePepper: string;
  /** Normalised to an origin (no path, no trailing slash). */
  webOrigin: string;
  /** The public site's origin; equal to webOrigin when one address serves both. */
  siteOrigin: string;
  /** Public base URL of the api with its path (e.g. `https://{host}/api`), no trailing slash. Callback URLs are `${publicApiUrl}/v1/...`. */
  publicApiUrl: string;
  /** The browser-facing path of `/v1` (`/api/v1` by default): what path-scoped cookies are set with. */
  publicApiPrefix: string;
  apiPort: number;
  workerHealthPort: number;
  evmRpcBase: string | undefined;
  onswitchBaseUrl: string;
  onswitchApiKey: string | undefined;
  /** 0x + 40 hex. The fixed fake address on fakes. */
  offrampFeeRecipient: string;
  chainHookSecret: string;
  /** The not-me link secret (at least 32 bytes). Set in production; unset elsewhere means recovery is off. Never log it. */
  notMeTokenSecret: string | undefined;
  baseStartBlock: bigint;
  baseScanMaxBlocks: bigint;
  trustProxy: boolean;
  enableTestRoutes: boolean;
  testRoutesKey: string | undefined;
  escrow: Escrow | undefined;
  piiKeys: Pii;
  ses: { region: string; accessKeyId: string; secretAccessKey: string; fromEmail: string; fromName: string; configurationSet: string | undefined } | undefined;
  zeptomail: { token: string; host: string; fromEmail: string; fromName: string } | undefined;
  brevo: { apiKey: string; fromEmail: string | undefined; fromName: string; smsSender: string } | undefined;
  alchemy: { notifyToken: string; webhookId: string; signingKey: string } | undefined;
  /** Set only when both KYC_API_KEY and KYC_APP_ID are: identity checks and person screening. Never log it. */
  kyc: { apiKey: string; appId: string } | undefined;
  /** Browser push: set only with all three WEB_PUSH_ settings. Never log the private key. */
  webPush: { publicKey: string; privateKey: string; subject: string } | undefined;
  sentryDsn: string | undefined;
};

/**
 * Only what opening sealed columns needs: SETTLE_ENV and the PII keys, with loadEnv's rules (keys required on
 * staging and production). For the ops CLI, which runs with the owner `DATABASE_URL` and none of the app's
 * other settings. The error names the bad variable, never its value.
 */
export function loadPiiEnv(source: Record<string, string | undefined> = process.env): { settleEnv: (typeof SETTLE_ENVS)[number]; piiKeys: Pii } {
  const settleEnv = z.enum(SETTLE_ENVS).safeParse(source["SETTLE_ENV"]);
  if (!settleEnv.success) throw new Error(`Invalid environment:\nSETTLE_ENV: one of ${SETTLE_ENVS.join(", ")}`);
  const raw = empty(source["PII_KEYS"]) as string | undefined;
  const current = empty(source["PII_KEY_CURRENT"]) as string | undefined;
  if (raw === undefined && current === undefined) {
    if (settleEnv.data === "staging" || settleEnv.data === "production") {
      throw new Error("Invalid environment:\nPII_KEYS: required when SETTLE_ENV is staging or production");
    }
    return { settleEnv: settleEnv.data, piiKeys: { current: "", keys: {}, order: [] } };
  }
  const r = parsePiiKeys(raw, current);
  if ("error" in r && r.error !== undefined) throw new Error(`Invalid environment:\n${r.path}: ${r.error}`);
  return { settleEnv: settleEnv.data, piiKeys: r.value };
}

/** Parses and validates the environment, throwing one error that names every bad variable. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  // The admin service's database login never sits beside the customer api's or the worker's (D12).
  if (source["DATABASE_ADMIN_URL"] !== undefined) {
    throw new Error("Invalid environment:\nDATABASE_ADMIN_URL: refused: the admin database login belongs only in the admin service's env file");
  }
  const r = schema.safeParse(source);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `${i.path.join(".") || "env"}: ${i.message}`);
    throw new Error(`Invalid environment:\n${lines.join("\n")}`);
  }
  const e = r.data;
  const parsed = PARSED.get(e) ?? {};
  return {
    nodeEnv: e.NODE_ENV,
    settleEnv: e.SETTLE_ENV,
    providers: e.PROVIDERS,
    email: { primary: e.EMAIL_PROVIDER, fallback: e.EMAIL_FALLBACK },
    sms: e.SMS_PROVIDER,
    databaseUrl: e.DATABASE_URL,
    databaseAppUrl: e.DATABASE_APP_URL,
    codePepper: e.CODE_PEPPER,
    webOrigin: new URL(e.WEB_ORIGIN).origin,
    siteOrigin: new URL(e.SITE_ORIGIN ?? e.WEB_ORIGIN).origin,
    publicApiUrl: (e.PUBLIC_API_URL ?? `http://localhost:${e.API_PORT}`).replace(/\/+$/, ""),
    publicApiPrefix: e.PUBLIC_API_PREFIX,
    apiPort: e.API_PORT,
    workerHealthPort: e.WORKER_HEALTH_PORT,
    evmRpcBase: e.EVM_RPC_BASE,
    onswitchBaseUrl: e.ONSWITCH_BASE_URL,
    onswitchApiKey: e.ONSWITCH_API_KEY,
    offrampFeeRecipient: e.OFFRAMP_FEE_RECIPIENT ?? FAKE_OFFRAMP_FEE_RECIPIENT,
    chainHookSecret: e.CHAIN_HOOK_SECRET,
    notMeTokenSecret: e.NOT_ME_TOKEN_SECRET,
    baseStartBlock: e.BASE_START_BLOCK ?? 1n,
    baseScanMaxBlocks: e.BASE_SCAN_MAX_BLOCKS,
    trustProxy: e.TRUST_PROXY,
    enableTestRoutes: e.ENABLE_TEST_ROUTES,
    testRoutesKey: e.TEST_ROUTES_KEY,
    escrow: parsed.escrow,
    piiKeys: parsed.pii ?? { current: "", keys: {}, order: [] },
    ...emailSendersOf(e),
    brevo: e.BREVO_API_KEY ? { apiKey: e.BREVO_API_KEY, fromEmail: e.BREVO_FROM_EMAIL, fromName: e.BREVO_FROM_NAME, smsSender: e.BREVO_SMS_SENDER } : undefined,
    alchemy:
      e.ALCHEMY_NOTIFY_TOKEN && e.ALCHEMY_WEBHOOK_ID && e.ALCHEMY_SIGNING_KEY
        ? { notifyToken: e.ALCHEMY_NOTIFY_TOKEN, webhookId: e.ALCHEMY_WEBHOOK_ID, signingKey: e.ALCHEMY_SIGNING_KEY }
        : undefined,
    kyc: e.KYC_API_KEY && e.KYC_APP_ID ? { apiKey: e.KYC_API_KEY, appId: e.KYC_APP_ID } : undefined,
    webPush:
      e.WEB_PUSH_PUBLIC_KEY && e.WEB_PUSH_PRIVATE_KEY && e.WEB_PUSH_SUBJECT
        ? { publicKey: e.WEB_PUSH_PUBLIC_KEY, privateKey: e.WEB_PUSH_PRIVATE_KEY, subject: e.WEB_PUSH_SUBJECT }
        : undefined,
    sentryDsn: e.SENTRY_DSN,
  };
}

type EmailSrc = Pick<
  z.infer<typeof base>,
  "SES_ACCESS_KEY_ID" | "SES_SECRET_ACCESS_KEY" | "SES_FROM_EMAIL" | "SES_REGION" | "SES_FROM_NAME" | "SES_CONFIGURATION_SET" | "ZEPTOMAIL_TOKEN" | "ZEPTOMAIL_FROM_EMAIL" | "ZEPTOMAIL_HOST" | "ZEPTOMAIL_FROM_NAME"
>;

function emailSendersOf(e: EmailSrc): Pick<Env, "ses" | "zeptomail"> {
  return {
    ses:
      e.SES_ACCESS_KEY_ID && e.SES_SECRET_ACCESS_KEY && e.SES_FROM_EMAIL
        ? { region: e.SES_REGION, accessKeyId: e.SES_ACCESS_KEY_ID, secretAccessKey: e.SES_SECRET_ACCESS_KEY, fromEmail: e.SES_FROM_EMAIL, fromName: e.SES_FROM_NAME, configurationSet: e.SES_CONFIGURATION_SET }
        : undefined,
    zeptomail:
      e.ZEPTOMAIL_TOKEN && e.ZEPTOMAIL_FROM_EMAIL
        ? { token: e.ZEPTOMAIL_TOKEN, host: e.ZEPTOMAIL_HOST, fromEmail: e.ZEPTOMAIL_FROM_EMAIL, fromName: e.ZEPTOMAIL_FROM_NAME }
        : undefined,
  };
}

// ---- the admin service (admin-api) -----------------------------------------------------------------

const RP_ID = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * The admin service's own schema: not an extension of the api's (which requires DATABASE_APP_URL). It shares the
 * api's settings for SETTLE_ENV, the PII keys, email routing, TRUST_PROXY and Sentry, and adds its own database login,
 * origin, WebAuthn RP id and port, and optionally the app's and the site's addresses for its emails.
 */
const adminBase = base
  .pick({
    NODE_ENV: true,
    SETTLE_ENV: true,
    EMAIL_PROVIDER: true,
    EMAIL_FALLBACK: true,
    TRUST_PROXY: true,
    PII_KEYS: true,
    PII_KEY_CURRENT: true,
    SES_REGION: true,
    SES_ACCESS_KEY_ID: true,
    SES_SECRET_ACCESS_KEY: true,
    SES_FROM_EMAIL: true,
    SES_FROM_NAME: true,
    SES_CONFIGURATION_SET: true,
    ZEPTOMAIL_TOKEN: true,
    ZEPTOMAIL_HOST: true,
    ZEPTOMAIL_FROM_EMAIL: true,
    ZEPTOMAIL_FROM_NAME: true,
    BREVO_API_KEY: true,
    BREVO_FROM_EMAIL: true,
    BREVO_FROM_NAME: true,
    SENTRY_DSN: true,
  })
  .extend({
    /** The admin login (settle_admin_login, D12). Never DATABASE_APP_URL: loadAdminEnv refuses it. */
    DATABASE_ADMIN_URL: z.string().url(),
    /** The console's origin (`https://{admin host}`): the CSRF check and the WebAuthn origin. */
    ADMIN_ORIGIN: z.string().url(),
    /** The WebAuthn relying party id: the admin host itself (D28). */
    ADMIN_RP_ID: z.string().regex(RP_ID, "must be a host name (lowercase, no scheme, port or path)"),
    /** Where the links and images in admin-api's emails point, as the api's. Unset: ADMIN_ORIGIN. */
    WEB_ORIGIN: optUrl,
    SITE_ORIGIN: optUrl,
    ADMIN_API_PORT: dflt(z.coerce.number().int().min(1).max(65535).default(4001)),
  });

const adminSchema = adminBase.superRefine((e, ctx) => {
  const issue: Issue = (path, message) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  const requireAll = (why: string, keys: ReadonlyArray<keyof typeof e>) => {
    for (const k of keys) if (e[k] === undefined) issue(String(k), `required ${why}`);
  };
  const parsed: { pii?: Pii } = {};
  PARSED.set(e, parsed);
  const deployed = e.SETTLE_ENV === "staging" || e.SETTLE_ENV === "production";
  if (e.SETTLE_ENV === "production" && (e.EMAIL_PROVIDER === "fake" || e.EMAIL_PROVIDER === "none")) {
    issue("EMAIL_PROVIDER", `EMAIL_PROVIDER=${e.EMAIL_PROVIDER} is refused when SETTLE_ENV=production`);
  }
  if (deployed && !e.TRUST_PROXY) issue("TRUST_PROXY", "must be true when SETTLE_ENV is staging or production: admin-api is always behind Caddy");
  const origin = new URL(e.ADMIN_ORIGIN);
  if (deployed && origin.protocol !== "https:") issue("ADMIN_ORIGIN", "must be https when SETTLE_ENV is staging or production");
  // D28: the passkeys are bound to the admin host itself, never a parent domain a sibling host could share.
  if (origin.hostname !== e.ADMIN_RP_ID) {
    issue("ADMIN_RP_ID", "must be ADMIN_ORIGIN's host exactly");
  }
  refineEmail(e, issue, requireAll);
  refinePii(e, parsed, issue, requireAll);
});

export type AdminEnv = {
  nodeEnv: Env["nodeEnv"];
  settleEnv: Env["settleEnv"];
  email: Env["email"];
  databaseAdminUrl: string;
  /** Normalised to an origin (no path, no trailing slash). */
  adminOrigin: string;
  adminRpId: string;
  /** For the emails admin-api sends: the app's and the site's origins, the console's own when unset. */
  webOrigin: string;
  siteOrigin: string;
  adminApiPort: number;
  trustProxy: boolean;
  piiKeys: Pii;
  ses: Env["ses"];
  zeptomail: Env["zeptomail"];
  brevo: { apiKey: string; fromEmail: string | undefined; fromName: string } | undefined;
  sentryDsn: string | undefined;
};

/**
 * The admin service's environment (admin-api). Refuses any DATABASE_APP_URL: the customer api's login never sits
 * beside the admin one. The error names the bad variable, never its value.
 */
export function loadAdminEnv(source: Record<string, string | undefined> = process.env): AdminEnv {
  if (source["DATABASE_APP_URL"] !== undefined) {
    throw new Error("Invalid environment:\nDATABASE_APP_URL: refused: admin-api connects only with DATABASE_ADMIN_URL");
  }
  const r = adminSchema.safeParse(source);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `${i.path.join(".") || "env"}: ${i.message}`);
    throw new Error(`Invalid environment:\n${lines.join("\n")}`);
  }
  const e = r.data;
  return {
    nodeEnv: e.NODE_ENV,
    settleEnv: e.SETTLE_ENV,
    email: { primary: e.EMAIL_PROVIDER, fallback: e.EMAIL_FALLBACK },
    databaseAdminUrl: e.DATABASE_ADMIN_URL,
    adminOrigin: new URL(e.ADMIN_ORIGIN).origin,
    webOrigin: new URL(e.WEB_ORIGIN ?? e.ADMIN_ORIGIN).origin,
    siteOrigin: new URL(e.SITE_ORIGIN ?? e.ADMIN_ORIGIN).origin,
    adminRpId: e.ADMIN_RP_ID,
    adminApiPort: e.ADMIN_API_PORT,
    trustProxy: e.TRUST_PROXY,
    piiKeys: PARSED.get(e)?.pii ?? { current: "", keys: {}, order: [] },
    ...emailSendersOf(e),
    brevo: e.BREVO_API_KEY ? { apiKey: e.BREVO_API_KEY, fromEmail: e.BREVO_FROM_EMAIL, fromName: e.BREVO_FROM_NAME } : undefined,
    sentryDsn: e.SENTRY_DSN,
  };
}
