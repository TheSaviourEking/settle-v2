import { TOKENS } from "@settle/adapter-evm";
import type { Env } from "@settle/config";
import type { Chain } from "@settle/contracts";
import { createFakeChain, createFakeNotifier, createFakeVault, createFakeWallet, migrateFakes } from "@settle/fakes";
import { createDb, createUnitOfWork, type Db } from "@settle/persistence";
import type { Clock, RandomSource } from "@settle/ports";
import { randomBytes, randomInt } from "node:crypto";
import { jsonLogger, type Logger } from "./log.js";
import type { WorkerDeps } from "./types.js";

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
  opts: { db?: Db; clock?: Clock; log?: Logger; workerId?: string } = {},
): Promise<{ deps: WorkerDeps; close(): Promise<void> }> {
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
    uow: createUnitOfWork(db),
    clock: opts.clock ?? systemClock,
    random: systemRandom,
    observer: createFakeChain({ db }),
    wallet,
    vault: createFakeVault({ db }),
    notifier: createFakeNotifier({ db }),
    payable,
    chains: POLLED_CHAINS,
    baseStartBlock: env.baseStartBlock,
    log: opts.log ?? jsonLogger,
    workerId: opts.workerId ?? `worker-${process.pid}-${randomBytes(4).toString("hex")}`,
  };
  return {
    deps,
    close: async () => {
      if (!opts.db) await db.$client.end();
    },
  };
}
