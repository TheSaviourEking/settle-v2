import type { Asset, Chain, ChainAddress, Outcome, Usd } from "@settle/contracts";

/** Key material that must never leak into logs, JSON or string interpolation. */
export interface SecretHandoff {
  reveal(): string;
}

const REDACTED = "[secret]";

class Secret implements SecretHandoff {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toJSON(): string {
    return REDACTED;
  }
  toString(): string {
    return REDACTED;
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return REDACTED;
  }
}

export const secretHandoff = (value: string): SecretHandoff => new Secret(value);

export interface WalletManifest {
  provider: string;
  receive: Array<{ chain: Chain; assets: Asset[] }>;
  createAccountRetrySafe: boolean;
}

export interface WalletProvider {
  manifest: WalletManifest;
  createAccount(i: {
    userId: string;
    label: string;
  }): Promise<Outcome<{ providerAccountId: string; addresses: ChainAddress[]; key: SecretHandoff | null }>>;
  balances(providerAccountId: string): Promise<Outcome<Array<{ chain: Chain; asset: Asset; amount: Usd }>>>;
}

export interface ObservedTransfer {
  chain: Chain;
  txHash: string;
  logIndex: number;
  tokenContract: string;
  asset: Asset | null;
  from: string;
  to: string;
  rawAmount: bigint;
  amount: Usd | null;
  blockNumber: bigint;
  confirmations: number;
}

/**
 * Registers addresses with the indexer so deposits to them are pushed as hints. The poller stays
 * the source of truth: a watch that never lands only costs latency. Adding an address that is
 * already watched is a no-op, so retries are safe.
 */
export interface AddressWatcher {
  watch(chain: Chain, addresses: string[]): Promise<Outcome<void>>;
}

export interface ChainObserver {
  transfersInTx(chain: Chain, txHash: string): Promise<Outcome<ObservedTransfer[] | "not_found">>;
  /**
   * `scannedTo` is the last block fully scanned, never beyond the chain head, and is not final.
   * Callers must rescan with an overlap of at least the chain's required confirmations, and re-check
   * confirmations via `transfersInTx` before crediting.
   */
  transfersTo(
    chain: Chain,
    addresses: string[],
    fromBlock: bigint,
  ): Promise<Outcome<{ transfers: ObservedTransfer[]; scannedTo: bigint }>>;
}

export interface BankDirectory {
  banks(): Promise<Outcome<Array<{ code: string; name: string }>>>;
  resolveAccount(i: { bankCode: string; accountNumber: string }): Promise<Outcome<{ accountName: string }>>;
}

export interface KeyVault {
  /**
   * Holds `key` for recovery (ADR 0006). The vault first checks that the key derives
   * `expect.evmAddress` (any case) and returns `rejected("ESCROW_KEY_MISMATCH")`, storing nothing, if
   * not. Escrowing a ref again is `ok` and keeps the first key. `unknown` means it may have been
   * stored; retrying is safe.
   */
  escrow(ref: string, key: SecretHandoff, expect: { evmAddress: string }): Promise<Outcome<void>>;
}

export interface Notifier {
  send(m: {
    channel: "sms" | "email";
    to: string;
    template: "sign_in_code" | "payment_received";
    data: Record<string, string>;
  }): Promise<Outcome<void>>;
}

/** One transactional email. Copy is rendered by us; the sender only delivers it. */
export interface EmailSender {
  send(m: { to: string; subject: string; text: string; html: string }): Promise<Outcome<void>>;
}

export interface SmsSender {
  send(m: { to: string; text: string }): Promise<Outcome<void>>;
}

/** A hint from a provider webhook: it says where to look, never what to credit. */
export type ProviderHint =
  | { kind: "deposit"; chain: Chain; txHash: string }
  | { kind: "payment_status"; reference: string };
