import { alchemyWebhookToHints, verifyAlchemyWebhook } from "@settle/adapter-alchemy";
import { onSwitchWebhookToHints, verifyOnSwitchWebhook } from "@settle/adapter-onswitch";
import { TOKENS } from "@settle/adapter-evm";
import type { Env } from "@settle/config";
import {
  createFakeBanks,
  createFakeChain,
  createFakeNotifier,
  createFakeVault,
  createFakeWallet,
  migrateFakes,
} from "@settle/fakes";
import { createDb, createUnitOfWork, fieldCipherForEnv, type Db } from "@settle/persistence";
import { loggerFromEnv } from "@settle/observability";
import type { Clock, Logger } from "@settle/ports";
import type { Hono } from "hono";
import { createApp } from "./app.js";
import { systemClock, systemRandom } from "./system.js";
import type { AppDeps, AppEnv, Fakes } from "./types.js";

export type Composed = {
  app: Hono<AppEnv>;
  services: AppDeps;
  close(): Promise<void>;
};

/**
 * The composition root: the only place that names a provider. `opts.db` and `opts.clock` are for
 * tests; by default the app connection comes from DATABASE_APP_URL and time from the system.
 */
export async function compose(env: Env, opts: { db?: Db; clock?: Clock; log?: (message: string, err: unknown) => void; logger?: Logger; alchemySigningKey?: string } = {}): Promise<Composed> {
  if (env.settleEnv === "production" && env.providers === "fake") throw new Error("PROVIDERS=fake is refused when SETTLE_ENV=production");
  if (env.providers !== "fake") {
    // Matches the worker: real wallets need a KeyVault adapter and sign-in needs a notification
    // channel, and neither exists yet. Refuse to start rather than serve a half-wired API.
    throw new Error("PROVIDERS=real is not supported until Phase 2 (no KeyVault adapter or notification channel yet); the api runs with PROVIDERS=fake only");
  }
  const db = opts.db ?? createDb(env.databaseAppUrl);
  const uow = createUnitOfWork(db, { cipher: fieldCipherForEnv(env) });

  // The fake schema is dev/test only and is created with the owner connection.
  if (!env.databaseUrl) throw new Error("DATABASE_URL (owner connection) is required to create the fake schema");
  await migrateFakes(env.databaseUrl);
  const chain = createFakeChain({ db });
  const notifier = createFakeNotifier({ db });
  const wallet = createFakeWallet({ db });
  const banks = createFakeBanks();
  const fakes: Fakes = { chain, notifier, wallet, vault: createFakeVault({ db }) };

  // Payers are only asked to pay on a chain/asset that is enabled AND that the wallet provider can receive.
  const payable = TOKENS.filter(
    (t) => t.enabled && wallet.manifest.receive.some((r) => r.chain === t.chain && r.assets.includes(t.asset)),
  ).map((t) => ({ chain: t.chain, asset: t.asset }));

  const serviceKey = env.onswitchApiKey ?? "";
  const alchemyKey = opts.alchemySigningKey ?? env.alchemy?.signingKey;
  const services: AppDeps = {
    env,
    uow,
    clock: opts.clock ?? systemClock,
    random: systemRandom,
    notifier,
    pepper: env.codePepper,
    banks,
    payable,
    hooks: {
      verifyOnSwitch: (raw, signature) => verifyOnSwitchWebhook(raw, signature, serviceKey),
      onSwitchHints: (raw) => onSwitchWebhookToHints(raw),
      ...(alchemyKey
        ? { verifyAlchemy: (raw: Uint8Array, signature: string | undefined) => verifyAlchemyWebhook(raw, signature, alchemyKey), alchemyHints: alchemyWebhookToHints }
        : {}),
    },
    fakes,
    logger: opts.logger ?? loggerFromEnv("api", env),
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
