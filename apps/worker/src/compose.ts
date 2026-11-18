import { TOKENS } from "@settle/adapter-evm";
import type { Env } from "@settle/config";
import type { Chain } from "@settle/contracts";
import { createFakeChain, createFakeNotifier, createFakeVault, createFakeWallet, createFakeWatcher, migrateFakes } from "@settle/fakes";
import { createDb, createUnitOfWork, fieldCipherForEnv, type Db } from "@settle/persistence";
import { loggerFromEnv } from "@settle/observability";
import type { Clock, Logger, RandomSource } from "@settle/ports";
import { randomBytes, randomInt } from "node:crypto";
import { DEFAULTS, type WorkerDeps } from "./types.js";

const systemClock: Clock = { now: () => new Date() };
const systemRandom: RandomSource = {
  bytes: (n) => new Uint8Array(randomBytes(n)),
  digits: (n) => Array.from({ length: n }, () => String(randomInt(10))).join(""),
};

/** Phase 1 enables Base only. */
const POLLED_CHAINS: ReadonlyArray<Chain> = ["base"];

/**
 * The worker's composition root, the counterpart of apps/api's: the only provider-aware code.
 * `opts.db` and `opts.clock` are for tests; by default the connection is DATABASE_APP_URL.
 */
export async function composeWorker(
  env: Env,
  opts: { db?: Db; clock?: Clock; log?: Logger; workerId?: string; leaseMs?: number; handlerTimeoutMs?: number } = {},
): Promise<{ deps: WorkerDeps; close(): Promise<void> }> {
  // A lease that can expire before its handler's timeout lets a second worker claim a message that is still running.
  const leaseMs = opts.leaseMs ?? DEFAULTS.leaseMs;
  const handlerTimeoutMs = opts.handlerTimeoutMs ?? DEFAULTS.handlerTimeoutMs;
  if (leaseMs <= handlerTimeoutMs) throw new Error(`leaseMs (${leaseMs}) must be greater than handlerTimeoutMs (${handlerTimeoutMs})`);
  if (env.settleEnv === "production" && env.providers === "fake") throw new Error("PROVIDERS=fake is refused when SETTLE_ENV=production");
  if (env.providers !== "fake") {
    // provisionWallet creates the provider account before it escrows the key. Without a real
    // KeyVault every signup would burn a provider account and end in needs_review, so refuse to start.
    throw new Error("PROVIDERS=real needs a KeyVault adapter, which does not exist yet; the worker runs with PROVIDERS=fake only");
  }
  const db = opts.db ?? createDb(env.databaseAppUrl);
  if (!env.databaseUrl) throw new Error("DATABASE_URL (owner connection) is required to create the fake schema");
  await migrateFakes(env.databaseUrl);
  const wallet = createFakeWallet({ db });

  const payable = TOKENS.filter(
    (t) => t.enabled && wallet.manifest.receive.some((r) => r.chain === t.chain && r.assets.includes(t.asset)),
  ).map((t) => ({ chain: t.chain, asset: t.asset }));

  const deps: WorkerDeps = {
    db,
    uow: createUnitOfWork(db, { cipher: fieldCipherForEnv(env) }),
    clock: opts.clock ?? systemClock,
    random: systemRandom,
    observer: createFakeChain({ db }),
    wallet,
    vault: createFakeVault({ db }),
    watcher: createFakeWatcher(), // Task 10 wires the Alchemy watcher
    notifier: createFakeNotifier({ db }),
    payable,
    chains: POLLED_CHAINS,
    baseStartBlock: env.baseStartBlock,
    log: opts.log ?? loggerFromEnv("worker", env),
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
