import { createOnSwitch, onSwitchWebhookToHints, verifyOnSwitchWebhook } from "@settle/adapter-onswitch";
import { createEvmObserver, TOKENS } from "@settle/adapter-evm";
import type { Env } from "@settle/config";
import { rejected } from "@settle/contracts";
import {
  createFakeBanks,
  createFakeChain,
  createFakeNotifier,
  createFakeVault,
  createFakeWallet,
  migrateFakes,
} from "@settle/fakes";
import { createDb, createUnitOfWork, type Db } from "@settle/persistence";
import type { BankDirectory, ChainObserver, Clock, Notifier, WalletProvider } from "@settle/ports";
import type { Hono } from "hono";
import { createApp } from "./app.js";
import { systemClock, systemRandom } from "./system.js";
import type { AppDeps, AppEnv, Fakes } from "./types.js";

export type Composed = {
  app: Hono<AppEnv>;
  services: AppDeps;
  wallet: WalletProvider;
  observer: ChainObserver;
  close(): Promise<void>;
};

/** No delivery channel is configured: fail closed rather than log a sign-in code anywhere. */
const unconfiguredNotifier: Notifier = {
  async send() {
    return rejected("PROVIDER_UNAVAILABLE", "No notification channel is configured");
  },
};

/**
 * The composition root: the only place that names a provider. `opts.db` and `opts.clock` are for
 * tests; by default the app connection comes from DATABASE_APP_URL and time from the system.
 */
export async function compose(env: Env, opts: { db?: Db; clock?: Clock; log?: (message: string, err: unknown) => void } = {}): Promise<Composed> {
  if (env.nodeEnv === "production" && env.providers === "fake") throw new Error("PROVIDERS=fake is refused in production");
  const db = opts.db ?? createDb(env.databaseAppUrl);
  const uow = createUnitOfWork(db);

  let wallet: WalletProvider;
  let banks: BankDirectory;
  let observer: ChainObserver;
  let notifier: Notifier;
  let fakes: Fakes | undefined;

  if (env.providers === "fake") {
    // The fake schema is dev/test only and is created with the owner connection.
    await migrateFakes(env.databaseUrl);
    const chain = createFakeChain({ db });
    const fakeNotifier = createFakeNotifier({ db });
    wallet = createFakeWallet({ db });
    banks = createFakeBanks();
    observer = chain;
    notifier = fakeNotifier;
    fakes = { chain, notifier: fakeNotifier, wallet, vault: createFakeVault({ db }) };
  } else {
    if (!env.onswitchApiKey || !env.evmRpcBase) throw new Error("PROVIDERS=real needs ONSWITCH_API_KEY and EVM_RPC_BASE");
    const onswitch = createOnSwitch({ baseUrl: env.onswitchBaseUrl, apiKey: env.onswitchApiKey });
    wallet = onswitch.wallet;
    banks = onswitch.banks;
    observer = createEvmObserver({ rpc: { base: env.evmRpcBase } });
    notifier = unconfiguredNotifier;
  }

  // Payers are only asked to pay on a chain/asset that is enabled AND that the wallet provider can receive.
  const payable = TOKENS.filter(
    (t) => t.enabled && wallet.manifest.receive.some((r) => r.chain === t.chain && r.assets.includes(t.asset)),
  ).map((t) => ({ chain: t.chain, asset: t.asset }));

  const serviceKey = env.onswitchApiKey ?? "";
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
    },
    ...(fakes ? { fakes } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  };

  return {
    app: createApp(services),
    services,
    wallet,
    observer,
    close: async () => {
      if (!opts.db) await db.$client.end();
    },
  };
}
