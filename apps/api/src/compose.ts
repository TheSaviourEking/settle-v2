import { alchemyWebhookToHints, verifyAlchemyWebhook } from "@settle/adapter-alchemy";
import { createBrevoEmail, createBrevoSms } from "@settle/adapter-brevo";
import { createDojah } from "@settle/adapter-dojah";
import { createOnSwitch, onSwitchWebhookToHints, verifyOnSwitchWebhook } from "@settle/adapter-onswitch";
import { createSesEmail } from "@settle/adapter-ses";
import { createZeptoMailEmail } from "@settle/adapter-zeptomail";
import { TOKENS } from "@settle/adapter-evm";
import {
  createRoutedNotifier,
  createSanctionsListScreening,
  createUnconfiguredKyc,
  createUnconfiguredScreening,
  joinScreening,
  withFlagOverlay,
  smokeSinkEnabled,
  unconfiguredEmail,
  unconfiguredSms,
  withSmokeSink,
} from "@settle/application";
import { FAKE_OFFRAMP_FEE_RECIPIENT, type Env } from "@settle/config";
import { renderNotification, type NotifyTemplate, type RenderedNotification } from "@settle/contracts";
import { createFakeBanks, createFakeChain, createFakeFlagOverlay, createFakeKyc, createFakeNotifier, createFakeOfframp, createFakePush, createFakeScreening, createFakeUsers, createFakeVault, createFakeWallet } from "@settle/fakes";
import { assertSharedSecret, createDb, createUnitOfWork, fieldCipherForEnv, type Db } from "@settle/persistence";
import { observabilityFromEnv } from "@settle/observability";
import type { BankDirectory, Clock, EmailSender, ErrorReporter, KycProvider, Logger, Notifier, OfframpProvider, ScreeningProvider, SmsSender, WalletProvider } from "@settle/ports";
import type { Hono } from "hono";
import { createApp } from "./app.js";
import { systemClock, systemRandom } from "./system.js";
import type { AppDeps, AppEnv, Fakes } from "./types.js";

export type Composed = {
  app: Hono<AppEnv>;
  services: AppDeps;
  close(): Promise<void>;
};

export type ComposeOptions = {
  /** Tests: the app connection. Default: DATABASE_APP_URL. */
  db?: Db;
  clock?: Clock;
  log?: (message: string, err: unknown) => void;
  logger?: Logger;
  /** Tests: the error reporter behind the default logger. Default: Sentry when SENTRY_DSN is set. */
  reporter?: ErrorReporter;
  /** Tests: the HTTP client of every HTTP provider adapter. Default: the global fetch. */
  fetch?: typeof fetch;
};

type HttpOpt = { fetch?: typeof fetch };

/**
 * Refusals that hold even for an Env that did not come from loadEnv: production never runs fakes,
 * real providers never run half-configured, and an email fallback is never the primary again.
 */
function assertComposable(env: Env): void {
  if (env.settleEnv === "production") {
    if (env.providers === "fake") throw new Error("PROVIDERS=fake is refused when SETTLE_ENV=production");
    if (env.email.primary === "fake" || env.email.primary === "none") throw new Error(`EMAIL_PROVIDER=${env.email.primary} is refused when SETTLE_ENV=production`);
    if (env.sms === "fake" || env.sms === "none") throw new Error(`SMS_PROVIDER=${env.sms} is refused when SETTLE_ENV=production`);
    // The not-me link token is derived from it; the value itself is never part of the message.
    if (Buffer.byteLength(env.notMeTokenSecret ?? "", "utf8") < 32) throw new Error("NOT_ME_TOKEN_SECRET (at least 32 bytes) is required when SETTLE_ENV=production");
  }
  if (env.providers === "real") {
    // The fake notifier's state lives in the fake schema, which real-provider environments never get.
    if (env.email.primary === "fake") throw new Error("EMAIL_PROVIDER=fake needs PROVIDERS=fake");
    if (env.sms === "fake") throw new Error("SMS_PROVIDER=fake needs PROVIDERS=fake");
    // The wallet provider calls this URL back: a loopback (loadEnv's default) must never reach wallet creation.
    if (!publicUrl(env.publicApiUrl)) throw new Error("PROVIDERS=real needs a public PUBLIC_API_URL (not empty, not loopback)");
    if (!/^0x[0-9a-fA-F]{40}$/.test(env.offrampFeeRecipient) || env.offrampFeeRecipient.toLowerCase() === FAKE_OFFRAMP_FEE_RECIPIENT) {
      throw new Error("PROVIDERS=real needs OFFRAMP_FEE_RECIPIENT (a real 0x address, not the fake one)");
    }
    const missing = Object.entries({
      ONSWITCH_API_KEY: env.onswitchApiKey,
      EVM_RPC_BASE: env.evmRpcBase,
      "ESCROW_PUBLIC_KEY_PEM/ESCROW_KEY_ID": env.escrow,
      "ALCHEMY_*": env.alchemy,
    })
      .filter(([, v]) => v === undefined || v === "")
      .map(([k]) => k);
    if (missing.length > 0) throw new Error(`PROVIDERS=real is missing ${missing.join(", ")}`);
  }
  if (env.email.fallback !== "none" && env.email.fallback === env.email.primary) {
    throw new Error("EMAIL_FALLBACK must differ from EMAIL_PROVIDER: a fallback to the same sender is no fallback");
  }
}

function publicUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return host !== "localhost" && !host.endsWith(".localhost") && !/^127\./.test(host) && host !== "[::1]" && host !== "0.0.0.0";
}

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`missing ${what}`);
  return v;
}

/** The keys a real email sender reads: the api's Env and admin-api's AdminEnv both carry them. */
type EmailEnv = { ses: Env["ses"]; zeptomail: Env["zeptomail"]; brevo: Pick<NonNullable<Env["brevo"]>, "apiKey" | "fromEmail" | "fromName"> | undefined };

function emailSender(name: Env["email"]["fallback"], env: EmailEnv, log: Logger, http: HttpOpt): EmailSender {
  switch (name) {
    case "ses":
      return createSesEmail({ ...need(env.ses, "SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY or SES_FROM_EMAIL"), log });
    case "zeptomail": {
      const c = need(env.zeptomail, "ZEPTOMAIL_TOKEN or ZEPTOMAIL_FROM_EMAIL");
      return createZeptoMailEmail({ token: c.token, host: c.host, fromEmail: c.fromEmail, fromName: c.fromName, log, ...http });
    }
    case "brevo": {
      const c = need(env.brevo, "BREVO_API_KEY");
      return createBrevoEmail({ apiKey: c.apiKey, fromEmail: need(c.fromEmail, "BREVO_FROM_EMAIL"), fromName: c.fromName, log, ...http });
    }
    case "none":
      return unconfiguredEmail;
  }
}

/**
 * The identity provider (`KycProvider` and person screening) when both KYC_API_KEY and KYC_APP_ID are set. With
 * either missing both stay unconfigured, and one boot line says so (key names only, never a value).
 */
function identityProvider(env: Env, log: Logger, http: HttpOpt): { kyc: KycProvider; screening: Pick<ScreeningProvider, "screenPerson"> } {
  if (env.kyc) return createDojah({ apiKey: env.kyc.apiKey, appId: env.kyc.appId, log: log.child({ adapter: "kyc" }), ...http });
  log.warn("kyc.unconfigured", { message: "identity checks are unconfigured: KYC_API_KEY and KYC_APP_ID are not both set" });
  return { kyc: createUnconfiguredKyc(), screening: createUnconfiguredScreening() };
}

/** The notifier's `render`, closed over this deployment's addresses: links in messages never come from code. */
function rendererFor(env: { webOrigin: string; siteOrigin: string }): (template: NotifyTemplate, data: Record<string, string>) => RenderedNotification {
  return (template, data) => renderNotification(template, data, { app: env.webOrigin, site: env.siteOrigin });
}

/**
 * Per channel: `fake` goes to the fake notifier (whose codes /_test/last-code reads), `none` fails
 * closed, and a real sender goes through the router, with the email fallback when one is set.
 */
function buildNotifier(env: Env, fake: () => Notifier, log: Logger, http: HttpOpt): Notifier {
  const base = buildChannels(env, fake, log, http);
  // Staging smoke test: recipients @smoke.settle.test go to the fake store, everyone else keeps the real route.
  return smokeSinkEnabled(env) ? withSmokeSink(fake(), base) : base;
}

function buildChannels(env: Env, fake: () => Notifier, log: Logger, http: HttpOpt): Notifier {
  const emailFake = env.email.primary === "fake";
  const smsFake = env.sms === "fake";
  const sms: SmsSender =
    env.sms === "brevo"
      ? (() => {
          const c = need(env.brevo, "BREVO_API_KEY");
          return createBrevoSms({ apiKey: c.apiKey, sender: c.smsSender, log, ...http });
        })()
      : unconfiguredSms;
  const primary = env.email.primary === "fake" ? "none" : env.email.primary;
  const routed = createRoutedNotifier({
    email: emailSender(primary, env, log, http),
    ...(env.email.fallback !== "none" ? { emailFallback: emailSender(env.email.fallback, env, log, http) } : {}),
    sms,
    render: rendererFor(env),
  });
  if (!emailFake && !smsFake) return routed;
  const f = fake();
  if (emailFake && smsFake) return f;
  return { send: (m) => ((m.channel === "sms" ? smsFake : emailFake) ? f.send(m) : routed.send(m)) };
}

/**
 * Email only, routed as the api routes it (primary, then the fallback); SMS is unconfigured. For admin-api, whose
 * invites are emailed directly (D29). `fake` goes to the fake notifier, `none` fails closed. Lives here because this
 * is the composition root that may name a provider.
 */
export function emailOnlyNotifier(env: EmailEnv & Pick<Env, "email" | "webOrigin" | "siteOrigin">, db: Db, log: Logger, http: HttpOpt = {}): Notifier {
  if (env.email.primary === "fake") return createFakeNotifier({ db });
  return createRoutedNotifier({
    email: emailSender(env.email.primary, env, log, http),
    ...(env.email.fallback !== "none" ? { emailFallback: emailSender(env.email.fallback, env, log, http) } : {}),
    sms: unconfiguredSms,
    render: rendererFor(env),
  });
}

/**
 * The composition root: the only place that names a provider. Each capability is its fake
 * (PROVIDERS=fake) or its real adapter. It never creates the fake schema (`migrate --with-fakes`
 * does), so the api never holds the owner connection.
 */
export async function compose(env: Env, opts: ComposeOptions = {}): Promise<Composed> {
  assertComposable(env);
  const logger = opts.logger ?? observabilityFromEnv("api", env, opts.reporter ? { reporter: opts.reporter } : {}).log;
  const http: HttpOpt = opts.fetch ? { fetch: opts.fetch } : {};
  const db = opts.db ?? createDb(env.databaseAppUrl);
  // The api builds the "It wasn't me" link token's hash and the worker the link: both must hold the same secret.
  // A mismatch refuses to start (M4); the error names only the env variable.
  if (env.notMeTokenSecret) {
    try {
      await assertSharedSecret(db, "not_me_token", "NOT_ME_TOKEN_SECRET", env.notMeTokenSecret);
    } catch (err) {
      if (!opts.db) await db.$client.end();
      throw err;
    }
  }
  let uow = createUnitOfWork(db, { cipher: fieldCipherForEnv(env), log: logger });

  let wallet: WalletProvider;
  let banks: BankDirectory;
  let offramp: OfframpProvider;
  let screening: ScreeningProvider;
  let kyc: KycProvider;
  let fakes: Fakes | undefined;
  if (env.providers === "fake") {
    wallet = createFakeWallet({ db });
    banks = createFakeBanks();
    const fakeOfframp = createFakeOfframp({ db, ...(opts.clock ? { clock: opts.clock } : {}) });
    offramp = fakeOfframp;
    const flags = createFakeFlagOverlay({ db });
    // Fake surface only: feature flags resolve through the test overlay. The real composition never wires it.
    uow = withFlagOverlay(uow, flags);
    const fakeScreening = createFakeScreening({ db });
    screening = fakeScreening;
    const fakeKyc = createFakeKyc({ db });
    kyc = fakeKyc;
    fakes = { chain: createFakeChain({ db }), notifier: createFakeNotifier({ db }), wallet, vault: createFakeVault({ db }), offramp: fakeOfframp, flags, screening: fakeScreening, users: createFakeUsers({ db }), kyc: fakeKyc, push: createFakePush({ db }) };
  } else {
    const onswitch = createOnSwitch({
      baseUrl: env.onswitchBaseUrl,
      apiKey: need(env.onswitchApiKey, "ONSWITCH_API_KEY"),
      callbackUrl: `${env.publicApiUrl}/v1/hooks/onswitch`,
      feeRecipient: env.offrampFeeRecipient,
      logger: logger.child({ adapter: "onswitch" }),
      ...http,
    });
    wallet = onswitch.wallet;
    banks = onswitch.banks;
    offramp = onswitch.offramp;
    // Identity checks and person screening come from the identity provider when its keys are set, else they
    // stay unconfigured (unknown: no tier is raised). Addresses are always screened against our own copy of the
    // published sanctions list, which the worker refreshes hourly (empty or stale fails closed).
    const identity = identityProvider(env, logger, http);
    kyc = identity.kyc;
    screening = joinScreening(identity.screening, createSanctionsListScreening({ uow, log: logger }));
  }
  const notifier = buildNotifier(env, () => fakes?.notifier ?? createFakeNotifier({ db }), logger, http);

  // Payers are only asked to pay on a chain/asset that is enabled AND that the wallet provider can receive.
  const payable = TOKENS.filter(
    (t) => t.enabled && wallet.manifest.receive.some((r) => r.chain === t.chain && r.assets.includes(t.asset)),
  ).map((t) => ({ chain: t.chain, asset: t.asset }));

  const serviceKey = env.onswitchApiKey ?? "";
  const alchemyKey = env.alchemy?.signingKey;
  const services: AppDeps = {
    env,
    uow,
    clock: opts.clock ?? systemClock,
    random: systemRandom,
    notifier,
    pepper: env.codePepper,
    banks,
    offramp,
    screening,
    kyc,
    notMeTokenSecret: env.notMeTokenSecret,
    wallet,
    payable,
    hooks: {
      verifyOnSwitch: (raw, signature) => verifyOnSwitchWebhook(raw, signature, serviceKey),
      onSwitchHints: (raw) => onSwitchWebhookToHints(raw),
      ...(alchemyKey
        ? { verifyAlchemy: (raw: Uint8Array, signature: string | undefined) => verifyAlchemyWebhook(raw, signature, alchemyKey), alchemyHints: alchemyWebhookToHints }
        : {}),
    },
    ...(fakes ? { fakes } : {}),
    logger,
    ...(opts.log ? { log: opts.log } : {}),
  };

  return {
    app: createApp(services),
    services,
    close: async () => {
      if (!opts.db) await db.$client.end();
    },
  };
}
