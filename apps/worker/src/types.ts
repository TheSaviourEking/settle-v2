import type { Asset, Chain } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type {
  AddressWatcher,
  ChainObserver,
  Clock,
  ErrorReporter,
  KeyVault,
  KycProvider,
  Logger,
  Notifier,
  OfframpProvider,
  PushSender,
  RandomSource,
  SanctionsListSource,
  ScreeningProvider,
  UnitOfWork,
  WalletProvider,
} from "@settle/ports";

export type WorkerDeps = {
  /** Outbox claim/complete/fail/defer run on this connection, outside any unit of work. */
  db: Db;
  uow: UnitOfWork;
  clock: Clock;
  random: RandomSource;
  observer: ChainObserver;
  wallet: WalletProvider;
  offramp: OfframpProvider;
  screening: ScreeningProvider;
  /** Identity facts: the worker polls document checks (`kycPoll`). */
  kyc: KycProvider;
  /** The published sanctions list our copy is refreshed from (`sanctions` loop). */
  sanctionsSource: SanctionsListSource;
  /** D3: where Settle's cash-out fee is paid on-chain (env OFFRAMP_FEE_RECIPIENT, never database config). */
  feeRecipient: string;
  vault: KeyVault;
  watcher: AddressWatcher;
  notifier: Notifier;
  payable: ReadonlyArray<{ chain: Chain; asset: Asset }>;
  /** Chains the poller scans. Phase 1: base only. */
  chains: ReadonlyArray<Chain>;
  baseStartBlock: bigint;
  log: Logger;
  /** Alerts for payouts that need a person (payout id only). */
  reporter: ErrorReporter;
  /** The web app's origin, for links in emails (env WEB_ORIGIN). */
  webOrigin: string;
  /** The public site's origin, for the links and pictures that live there (env SITE_ORIGIN). */
  siteOrigin: string;
  /** Browser push; undefined when the push keys are not set, and `notify.push` jobs then complete unsent. */
  push: PushSender | undefined;
  /** Derives the "It wasn't me" link token (env NOT_ME_TOKEN_SECRET). Unset outside production: recovery is off. Never log it. */
  notMeTokenSecret: string | undefined;
  workerId: string;
  /** Tunables; the defaults are the production values. Tests inject shorter ones. */
  leaseMs?: number;
  handlerTimeoutMs?: number;
  batchLimit?: number;
  outboxIntervalMs?: number;
  pollIntervalMs?: number;
  /** How often the payout poll runs (tracking, funding resolution, slow notices, review flags, late watch). */
  payoutPollIntervalMs?: number;
  /** How often the document poll (`kycPoll`) asks the identity provider about pending checks. */
  kycPollIntervalMs?: number;
  /** How often the sanctions list is refreshed from its source. */
  sanctionsIntervalMs?: number;
  /** How often the ops monitors run (the BVN not-found spike check). */
  monitorsIntervalMs?: number;
  retentionIntervalMs?: number;
  /** How often the statement loop looks whether there are statements to queue (it queues at most once a minute). */
  statementsIntervalMs?: number;
  /** How often the recon loop looks for a requested run or a due scheduled one (D5). */
  reconTickMs?: number;
  /** Scheduled recon runs start every this many minutes of the Lagos day (:00, :15, :30, :45). */
  reconSlotMinutes?: number;
  /** Least time between two heartbeat-row writes of one loop (readyz allows 2 min). */
  heartbeatWriteMs?: number;
};

export const DEFAULTS = {
  leaseMs: 60_000,
  handlerTimeoutMs: 30_000,
  batchLimit: 10,
  outboxIntervalMs: 1_000,
  pollIntervalMs: 15_000,
  payoutPollIntervalMs: 5_000,
  /** The most payouts one poll pass handles per sweep. */
  payoutBatch: 10,
  kycPollIntervalMs: 60_000,
  sanctionsIntervalMs: 3_600_000,
  monitorsIntervalMs: 900_000,
  retentionIntervalMs: 3_600_000,
  statementsIntervalMs: 15_000,
  reconTickMs: 30_000,
  reconSlotMinutes: 15,
  heartbeatWriteMs: 15_000,
} as const;

/** What the runner does with a message once its handler has decided. */
export type Action =
  | { do: "complete" }
  | { do: "defer"; delayMs: number }
  /** `retryInMs`: wait this long instead of the outbox's own backoff (seconds, doubling, at most 15 minutes). */
  | { do: "fail"; error: string; maxAttempts: number; retryInMs?: number };

export const complete: Action = { do: "complete" };
export const failWith = (error: string, maxAttempts: number): Action => ({ do: "fail", error, maxAttempts });
