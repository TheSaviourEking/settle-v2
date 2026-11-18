import type { Asset, Chain } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { AddressWatcher, ChainObserver, Clock, KeyVault, Logger, Notifier, RandomSource, UnitOfWork, WalletProvider } from "@settle/ports";

export type WorkerDeps = {
  /** Outbox claim/complete/fail/defer run on this connection, outside any unit of work. */
  db: Db;
  uow: UnitOfWork;
  clock: Clock;
  random: RandomSource;
  observer: ChainObserver;
  wallet: WalletProvider;
  vault: KeyVault;
  watcher: AddressWatcher;
  notifier: Notifier;
  payable: ReadonlyArray<{ chain: Chain; asset: Asset }>;
  /** Chains the poller scans. Phase 1: base only. */
  chains: ReadonlyArray<Chain>;
  baseStartBlock: bigint;
  log: Logger;
  workerId: string;
  /** Tunables; the defaults are the production values. Tests inject shorter ones. */
  leaseMs?: number;
  handlerTimeoutMs?: number;
  batchLimit?: number;
  outboxIntervalMs?: number;
  pollIntervalMs?: number;
  retentionIntervalMs?: number;
  /** Least time between two heartbeat-row writes of one loop (readyz allows 2 min). */
  heartbeatWriteMs?: number;
};

export const DEFAULTS = {
  leaseMs: 60_000,
  handlerTimeoutMs: 30_000,
  batchLimit: 10,
  outboxIntervalMs: 1_000,
  pollIntervalMs: 15_000,
  retentionIntervalMs: 3_600_000,
  heartbeatWriteMs: 15_000,
} as const;

/** What the runner does with a message once its handler has decided. */
export type Action =
  | { do: "complete" }
  | { do: "defer"; delayMs: number }
  | { do: "fail"; error: string; maxAttempts: number };

export const complete: Action = { do: "complete" };
export const failWith = (error: string, maxAttempts: number): Action => ({ do: "fail", error, maxAttempts });
