import type { Env } from "@settle/config";
import type { Asset, Chain } from "@settle/contracts";
import type { FakeChain, FakeFlagOverlay, FakeKyc, FakeNotifier, FakeOfframp, FakePush, FakeScreening, FakeUsers, FakeVault } from "@settle/fakes";
import type { BankDirectory, Clock, KycProvider, Logger, Notifier, OfframpProvider, ProviderHint, RandomSource, ScreeningProvider, UnitOfWork, WalletProvider } from "@settle/ports";

export type AppEnv = {
  Variables: {
    userId: string;
    sessionId: string;
    authKind: "cookie" | "bearer";
    rawBody: Uint8Array;
    requestId: string;
  };
};

export type Fakes = { chain: FakeChain; notifier: FakeNotifier; wallet: WalletProvider; vault: FakeVault; offramp: FakeOfframp; flags: FakeFlagOverlay; screening: FakeScreening; users: FakeUsers; kyc: FakeKyc; push: FakePush };

/** Everything the HTTP layer needs. Built by compose.ts; the routes know no provider by name. */
export type AppDeps = {
  env: Pick<Env, "webOrigin" | "siteOrigin" | "publicApiPrefix" | "trustProxy" | "enableTestRoutes" | "chainHookSecret" | "providers" | "settleEnv" | "testRoutesKey" | "webPush">;
  uow: UnitOfWork;
  clock: Clock;
  random: RandomSource;
  notifier: Notifier;
  pepper: string;
  banks: BankDirectory;
  offramp: OfframpProvider;
  screening: ScreeningProvider;
  kyc: KycProvider;
  /**
   * Env NOT_ME_TOKEN_SECRET: recovery stores the "It wasn't me" token's hash with each contact change. Unset
   * (allowed outside production) means recovery is off. Never logged.
   */
  notMeTokenSecret: string | undefined;
  /** Network-cost estimates for sends and withdrawals. */
  wallet: WalletProvider;
  payable: ReadonlyArray<{ chain: Chain; asset: Asset }>;
  hooks: {
    /** Signature over the raw bytes. False for anything that does not verify. */
    verifyOnSwitch(raw: Uint8Array, signature: string | undefined): boolean;
    /** Where to look; never what to credit. */
    onSwitchHints(raw: Uint8Array): ProviderHint[];
    /** Both present only when a chain-webhook signing key is configured; `/hooks/alchemy` exists only then. */
    verifyAlchemy?(raw: Uint8Array, signature: string | undefined): boolean;
    alchemyHints?(raw: Uint8Array): ProviderHint[];
  };
  /** Readiness probe's database budget in ms. Default 2000; tests shorten it. */
  readyTimeoutMs?: number;
  /** Present only when the fakes are wired (PROVIDERS=fake). */
  fakes?: Fakes;
  /** Structured logger (access log, errors). Absent: nothing is logged. */
  logger?: Logger;
  /** Overrides where handled/unhandled error reports go; tests use it. Default: `logger`. */
  log?: (message: string, err: unknown) => void;
};
