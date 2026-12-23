import { createAlchemyWatcher } from "@settle/adapter-alchemy";
import { createBrevoEmail, createBrevoSms } from "@settle/adapter-brevo";
import { createDojah } from "@settle/adapter-dojah";
import { createEscrowVault } from "@settle/adapter-escrow";
import { createEvmObserver, TOKENS } from "@settle/adapter-evm";
import { createOfacSdnSource } from "@settle/adapter-ofac";
import { createOnSwitch } from "@settle/adapter-onswitch";
import { createSesEmail } from "@settle/adapter-ses";
import { createWebPush } from "@settle/adapter-webpush";
import { createZeptoMailEmail } from "@settle/adapter-zeptomail";
import {
  createRoutedNotifier,
  createSanctionsListScreening,
  createUnconfiguredKyc,
  createUnconfiguredScreening,
  joinScreening,
  smokeSinkEnabled,
  unconfiguredEmail,
  unconfiguredSms,
  withFlagOverlay,
  withSmokeSink,
} from "@settle/application";
import { FAKE_OFFRAMP_FEE_RECIPIENT, type Env } from "@settle/config";
import { renderNotification, type Chain, type NotifyTemplate, type RenderedNotification } from "@settle/contracts";
import {
  createFakeChain,
  createFakeFlagOverlay,
  createFakeKyc,
  createFakeNotifier,
  createFakeOfframp,
  createFakePush,
  createFakeSanctionsSource,
  createFakeScreening,
  createFakeVault,
  createFakeWallet,
  createFakeWatcher,
} from "@settle/fakes";
import { assertSharedSecret, createDb, createUnitOfWork, fieldCipherForEnv, type Db } from "@settle/persistence";
import { observabilityFromEnv } from "@settle/observability";
import type {
  AddressWatcher,
  ChainObserver,
  Clock,
  EmailSender,
  KeyVault,
  KycProvider,
  Logger,
  Notifier,
  OfframpProvider,
  PushSender,
  RandomSource,
  SanctionsListSource,
  SmsSender,
  ErrorReporter,
  ScreeningProvider,
  WalletProvider,
} from "@settle/ports";
import { randomBytes, randomInt } from "node:crypto";
import { DEFAULTS, type WorkerDeps } from "./types.js";

const systemClock: Clock = { now: () => new Date() };
const systemRandom: RandomSource = {
  bytes: (n) => new Uint8Array(randomBytes(n)),
  digits: (n) => Array.from({ length: n }, () => String(randomInt(10))).join(""),
};

/** Phase 1 enables Base only. */
const POLLED_CHAINS: ReadonlyArray<Chain> = ["base"];

type HttpOpt = { fetch?: typeof fetch };

/**
 * Refusals that hold even for an Env that did not come from loadEnv (the api's root has the same):
 * production never runs fakes, real providers never run half-configured (a missing escrow key would
 * burn a provider wallet per signup), and an email fallback is never the primary again.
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
    // The worker initiates every payout with this address: a fake one would pay Settle's fee to nobody.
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

function emailSender(name: Env["email"]["fallback"], env: Env, log: Logger, http: HttpOpt): EmailSender {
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
function rendererFor(env: Env): (template: NotifyTemplate, data: Record<string, string>) => RenderedNotification {
  return (template, data) => renderNotification(template, data, { app: env.webOrigin, site: env.siteOrigin });
}

/**
 * Browser push, when its keys are set. Local and CI runs on fakes record instead of sending; staging keeps the real
 * sender whatever its providers, so it can be tried on a real device.
 */
function pushSender(env: Env, db: Db, log: Logger, http: HttpOpt): PushSender | undefined {
  if (!env.webPush) return undefined;
  if (env.providers === "fake" && (env.settleEnv === "local" || env.settleEnv === "ci")) return createFakePush({ db });
  return createWebPush({ ...env.webPush, log: log.child({ adapter: "webpush" }), ...http });
}

/** Per channel: `fake` to the fake notifier, `none` fails closed, a real sender via the router (with the email fallback). */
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

export type ComposeWorkerOptions = {
  /** Tests: the app connection. Default: DATABASE_APP_URL. */
  db?: Db;
  clock?: Clock;
  log?: Logger;
  /** Tests: the error reporter. Default: Sentry when SENTRY_DSN is set. */
  reporter?: ErrorReporter;
  workerId?: string;
  leaseMs?: number;
  handlerTimeoutMs?: number;
  /** Tests: the HTTP client of every HTTP provider adapter. Default: the global fetch. */
  fetch?: typeof fetch;
};

/**
 * The worker's composition root, the counterpart of apps/api's: the only provider-aware code. Each
 * capability is its fake (PROVIDERS=fake) or its real adapter. It never creates the fake schema
 * (`migrate --with-fakes` does), so the worker never holds the owner connection.
 */
export async function composeWorker(env: Env, opts: ComposeWorkerOptions = {}): Promise<{ deps: WorkerDeps; close(): Promise<void> }> {
  // A lease that can expire before its handler's timeout lets a second worker claim a message that is still running.
  const leaseMs = opts.leaseMs ?? DEFAULTS.leaseMs;
  const handlerTimeoutMs = opts.handlerTimeoutMs ?? DEFAULTS.handlerTimeoutMs;
  if (leaseMs <= handlerTimeoutMs) throw new Error(`leaseMs (${leaseMs}) must be greater than handlerTimeoutMs (${handlerTimeoutMs})`);
  assertComposable(env);
  // One reporter for the logger (alert events) and the deps (captures): an alert is sent once.
  const obs = observabilityFromEnv("worker", env, opts.reporter ? { reporter: opts.reporter } : {});
  const log = opts.log ?? obs.log;
  const http: HttpOpt = opts.fetch ? { fetch: opts.fetch } : {};
  const clock = opts.clock ?? systemClock;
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

  let wallet: WalletProvider;
  let offramp: OfframpProvider;
  let screening: ScreeningProvider;
  let kyc: KycProvider;
  let sanctionsSource: SanctionsListSource;
  let observer: ChainObserver;
  let vault: KeyVault;
  let watcher: AddressWatcher;
  let uow = createUnitOfWork(db, { cipher: fieldCipherForEnv(env), log });
  if (env.providers === "fake") {
    // Fake surface only: feature flags resolve through the test overlay (the api's route sets it). The real composition never wires it.
    uow = withFlagOverlay(uow, createFakeFlagOverlay({ db }));
    const chain = createFakeChain({ db });
    observer = chain;
    // On one store with the chain: a funding transfer lands on the fake chain, where the offramp and the
    // funding resolution can see it, and a failed payout's refund comes back as a deposit.
    wallet = createFakeWallet({ db, chain });
    offramp = createFakeOfframp({ db, chain, clock });
    screening = createFakeScreening({ db });
    // On the fake store the api's fake writes to: a document the api submitted is the one the poll reads.
    kyc = createFakeKyc({ db });
    // The fake list, on the fake store; fake screening above keeps e2e's block and unblock working.
    sanctionsSource = createFakeSanctionsSource({ db });
    vault = createFakeVault({ db });
    watcher = createFakeWatcher();
  } else {
    const escrow = need(env.escrow, "ESCROW_PUBLIC_KEY_PEM");
    const alchemy = need(env.alchemy, "ALCHEMY_*");
    const onswitch = createOnSwitch({
      baseUrl: env.onswitchBaseUrl,
      apiKey: need(env.onswitchApiKey, "ONSWITCH_API_KEY"),
      callbackUrl: `${env.publicApiUrl}/v1/hooks/onswitch`,
      feeRecipient: env.offrampFeeRecipient,
      logger: log.child({ adapter: "onswitch" }),
      ...http,
    });
    wallet = onswitch.wallet;
    offramp = onswitch.offramp;
    // Identity checks and person screening come from the identity provider when its keys are set, else they
    // stay unconfigured (every document result unknown, so nothing is approved). Addresses are always screened
    // against our own copy of the published sanctions list, refreshed hourly (empty or stale fails closed).
    const identity = identityProvider(env, log, http);
    kyc = identity.kyc;
    screening = joinScreening(identity.screening, createSanctionsListScreening({ uow, log }));
    sanctionsSource = createOfacSdnSource({ ...http });
    observer = createEvmObserver({ rpc: { base: need(env.evmRpcBase, "EVM_RPC_BASE") }, maxBlocks: env.baseScanMaxBlocks, ...http });
    vault = createEscrowVault({ db, publicKeyPem: escrow.publicKeyPem, keyId: escrow.keyId, clock, logger: log.child({ adapter: "escrow" }) });
    watcher = createAlchemyWatcher({ notifyToken: alchemy.notifyToken, webhookId: alchemy.webhookId, log: log.child({ adapter: "alchemy" }), ...http });
  }

  const payable = TOKENS.filter(
    (t) => t.enabled && wallet.manifest.receive.some((r) => r.chain === t.chain && r.assets.includes(t.asset)),
  ).map((t) => ({ chain: t.chain, asset: t.asset }));

  const deps: WorkerDeps = {
    db,
    uow,
    clock,
    random: systemRandom,
    observer,
    wallet,
    offramp,
    screening,
    kyc,
    sanctionsSource,
    feeRecipient: env.offrampFeeRecipient,
    webOrigin: env.webOrigin,
    siteOrigin: env.siteOrigin,
    push: pushSender(env, db, log, http),
    notMeTokenSecret: env.notMeTokenSecret,
    vault,
    watcher,
    notifier: buildNotifier(env, () => createFakeNotifier({ db }), log, http),
    payable,
    chains: POLLED_CHAINS,
    baseStartBlock: env.baseStartBlock,
    log,
    reporter: obs.reporter,
    ...(opts.leaseMs !== undefined ? { leaseMs: opts.leaseMs } : {}),
    ...(opts.handlerTimeoutMs !== undefined ? { handlerTimeoutMs: opts.handlerTimeoutMs } : {}),
    workerId: opts.workerId ?? `worker-${process.pid}-${randomBytes(4).toString("hex")}`,
  };
  return {
    deps,
    close: async () => {
      if (!opts.db) await db.$client.end();
    },
  };
}
