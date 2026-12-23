import type { Asset, Chain, ChainAddress, IdConfirmation, Ngn, NotifyTemplate, Outcome, PersonName, ProviderPayoutStatus, Usd } from "@settle/contracts";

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
  /** A transfer moves money: it is never safe to repeat blindly after an `unknown`. */
  transferRetrySafe: false;
}

export interface WalletProvider {
  manifest: WalletManifest;
  createAccount(i: {
    userId: string;
    label: string;
  }): Promise<Outcome<{ providerAccountId: string; addresses: ChainAddress[]; key: SecretHandoff | null }>>;
  balances(providerAccountId: string): Promise<Outcome<Array<{ chain: Chain; asset: Asset; amount: Usd }>>>;
  /**
   * Sends `amount` from the account to `to`. `unknown` means the money may or may not have moved.
   * `rejected` releases the payout's reserve, so an adapter returns it only when nothing can have moved:
   * its own input checks, or the provider's definitive refusal. Anything ambiguous is `unknown`.
   */
  transfer(i: {
    providerAccountId: string;
    to: string;
    asset: "base:usdc";
    amount: Usd;
  }): Promise<Outcome<{ providerRef: string | null; txHash: string | null; feeUsd: Usd | null }>>;
  /** The network fee a transfer of `amount` to `to` would cost now. Read-only, so retry is safe. */
  estimateFee(i: { providerAccountId: string; to: string; asset: "base:usdc"; amount: Usd }): Promise<Outcome<Usd>>;
}

export interface ScreeningManifest {
  provider: string;
  chains: Chain[];
}

/**
 * Checks a crypto address before money goes to it, and a person before a tier is raised. `unknown` fails
 * closed: the caller treats it as not clear.
 */
export interface ScreeningProvider {
  manifest: ScreeningManifest;
  screenAddress(i: { chain: Chain; address: string }): Promise<Outcome<{ result: "clear" | "blocked" }>>;
  screenPerson(i: { name: PersonName; dob: string | null; country: "NG" }): Promise<Outcome<{ result: "clear" | "review" | "blocked" }>>;
}

/**
 * What identifies one published copy of a sanctions list: the source's `Last-Modified` and `Digest` validators (null
 * when it sent none) and the list's own publish date. Two versions are the same list only when both `lastModified`
 * are non-null and equal and, where both carry a `digest`, the digests are equal too: null on either side never is.
 */
export type SanctionsListVersion = { lastModified: string | null; digest: string | null; publishDate: string | null };
/**
 * Whether `a` and `b` name the same published list: both `lastModified` non-null and equal and, when both carry a
 * `digest`, equal digests. A null `lastModified` on either side is never the same, so a source that sends no
 * validators is always downloaded and stored again.
 */
export function sameSanctionsListVersion(a: SanctionsListVersion | null, b: SanctionsListVersion | null): boolean {
  if (!a || !b || a.lastModified === null || b.lastModified === null || a.lastModified !== b.lastModified) return false;
  return a.digest === null || b.digest === null || a.digest === b.digest;
}
/** One listed address as published, under one symbol (an address listed under two symbols is two entries). */
export type SanctionsEntry = { address: string; symbol: string; sdnUid: number };

/** The published sanctions list, downloaded whole. The worker refreshes our own copy from it every hour. */
export interface SanctionsListSource {
  manifest: { provider: string };
  /**
   * `changed: false` when the source's validators equal `since`. 120 s deadline (the Global Constraints exception).
   * An aborted `signal` ends the call at once with `unknown` (R11).
   */
  fetchList(i: {
    since: SanctionsListVersion | null;
    signal?: AbortSignal;
  }): Promise<Outcome<{ changed: false; version: SanctionsListVersion } | ({ changed: true; version: SanctionsListVersion; entries: SanctionsEntry[] } & SanctionsListSkipped)>>;
}
/**
 * What a source saw but could not turn into entries. `unrecognisedIds`: ids whose type names a digital currency
 * but not in the exact "Digital Currency Address - " form. Absent means none.
 */
export type SanctionsListSkipped = { unrecognisedIds?: number };

export interface KycManifest {
  provider: string;
  /** The kinds `lookupId` can answer. */
  idKinds: Array<"bvn" | "nin">;
  /** The kinds `confirmId` can answer. */
  confirmKinds: Array<"bvn">;
  /** Whether `submitDocument` and `documentResult` work at all (Tier 3, and the recovery photo route). */
  documents: boolean;
  /**
   * Whether `documentResult` reports the name the document shows (`name` non-null on a decided check). Recovery by
   * photo is offered only when it does: the name is the step-1 account match D11 needs, and without it a person
   * approving the check would have nothing to compare (the images are not kept).
   */
  documentNames: boolean;
}

/**
 * Identity facts from a provider. It only returns facts: the name match and the confirmation verdict are ours.
 * `rejected("NOT_FOUND")` means the number does not exist. A document check is asynchronous: the worker polls
 * `documentResult`.
 */
export interface KycProvider {
  manifest: KycManifest;
  /** `dob` is `yyyy-mm-dd` or null: the adapter normalises the vendor's format, because `confirmId` sends it on. */
  lookupId(i: { kind: "bvn" | "nin"; number: string }): Promise<Outcome<{ name: PersonName; dob: string | null }>>;
  /**
   * Whether this name and date of birth belong to the number, field by field; the record is never returned (D1).
   * Only a clear "no such number" is `rejected("NOT_FOUND")`, and that answer is final (it counts as a try). The
   * adapter maps the vendor's answer so:
   *  - a JSON-bodied 4xx other than 401, 402, 403, 408, 424 and 429 is `rejected` NOT_FOUND;
   *  - 401, 402, 403, 408, 424 and 429, a 4xx without a JSON body, any 5xx and a timeout are `unknown`.
   * Any other `rejected` code is treated by the caller like `unknown`: our side failed, not the number.
   */
  confirmId(i: { kind: "bvn"; number: string; name: PersonName; dob: string | null }): Promise<Outcome<IdConfirmation>>;
  /** `ref` is our pre-generated `identity_checks.id`. The images are never stored or logged. */
  submitDocument(i: { ref: string; front: Uint8Array; back?: Uint8Array; selfie: Uint8Array }): Promise<Outcome<{ providerRef: string }>>;
  documentResult(providerRef: string): Promise<Outcome<{ status: "pending" | "approved" | "rejected" | "review"; name: PersonName | null }>>;
}

export interface OfframpManifest {
  provider: string;
  corridors: Array<{ country: "NG"; currency: "NGN"; minUsd: Usd; maxUsd: Usd }>;
  funding: Array<"deposit_address" | "from_account">;
}

/** An unrecognised provider status is `unknown`, never a view. */
export interface OfframpView {
  status: ProviderPayoutStatus;
  providerRate: string;
  ngnOut: Ngn;
  deposit: { address: string; amount: Usd; expiresAt: Date } | null;
  feeUsd: Usd | null;
  depositTxHash: string | null;
}

export interface OfframpProvider {
  manifest: OfframpManifest;
  quote(i: {
    amount: Usd;
    country: "NG";
    asset: "base:usdc";
    feeBps: number;
  }): Promise<Outcome<{ providerRate: string; ngnOut: Ngn; expiresAt: Date }>>;
  /** Idempotent on `payoutId`: initiating an existing payout returns its view. */
  initiate(i: {
    payoutId: string;
    amount: Usd;
    asset: "base:usdc";
    feeBps: number;
    feeRecipient: string;
    refundAddress: string;
    beneficiary: { bankCode: string; accountNumber: string; accountName: string };
    senderName: string;
    narration: string;
    purpose: "own_account";
    funding: { mode: "deposit_address" } | { mode: "from_account"; providerAccountId: string };
  }): Promise<Outcome<OfframpView>>;
  status(payoutId: string): Promise<Outcome<OfframpView>>;
}

/** A mined transaction, as `ChainObserver.txReceipt` reports it. */
export interface TxReceipt {
  blockNumber: bigint;
  confirmations: number;
  status: "success" | "reverted";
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
  /** The chain's current head block as the node reports it (not final: it can reorg). */
  head(chain: Chain): Promise<Outcome<bigint>>;
  transfersInTx(chain: Chain, txHash: string): Promise<Outcome<ObservedTransfer[] | "not_found">>;
  /**
   * The mined receipt of `txHash`, whatever it carries: its block, confirmations and whether it succeeded.
   * A reverted transaction (no Transfer logs) is found here even though `transfersInTx` has nothing to show.
   * `not_found`: no receipt (not mined, dropped or reorged out); never proof that nothing will be mined.
   */
  txReceipt(chain: Chain, txHash: string): Promise<Outcome<TxReceipt | "not_found">>;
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
  /**
   * The on-chain balance of every enabled token for `chain`, for each of `addresses`, read at `atBlock`.
   * One entry per address and token that was read. An address that could not be read is MISSING from
   * `ok`, never reported as 0. At most 50 addresses per call (more is `rejected`).
   */
  tokenBalances(
    chain: Chain,
    addresses: string[],
    atBlock: bigint,
  ): Promise<Outcome<Array<{ address: string; asset: Asset; amount: Usd }>>>;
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
    template: NotifyTemplate;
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

/**
 * Delivers one browser push to one subscription. The sender encrypts it for that browser. `rejected("PUSH_GONE")`
 * means the subscription no longer exists; any other `rejected` is permanent for this message; `unknown` may or may not
 * have been accepted. Neither the address nor the keys are logged.
 */
export interface PushSender {
  send(
    s: { endpoint: string; p256dh: string; auth: string },
    m: { title: string; body: string; url: string; tag: string; urgency: "high" | "normal" | "low"; ttlSeconds: number },
  ): Promise<Outcome<void>>;
}

/**
 * WebAuthn ceremonies for the admin console (D14: passkeys only). `userVerification` is always `"required"`,
 * credentials are discoverable and attestation is `"none"`. A response without the UV flag is
 * `rejected("UV_REQUIRED")`; any other bad response is `rejected` with a short code. The application reads the
 * credential id from a response's standard `id` field. Nothing here logs: a public key,
 * challenge or response never leaves the call.
 *
 * The one exception to "every port call returns `Outcome`": the two `*Options` calls are local crypto and cannot be
 * `unknown`, so they return plain promises. The verify calls are local too and never answer `unknown`. This is not a
 * provider, so the real adapter (`@settle/adapter-webauthn`) is used in every mode; the fake is for unit tests only.
 */
export interface PasskeyVerifier {
  /** `user.id` is the admin's id; it comes back as the assertion's `userHandle`. `exclude` lists credential ids (base64url). */
  registrationOptions(i: {
    rpId: string;
    rpName: "Settle Admin";
    user: { id: string; name: string; displayName: string };
    exclude: string[];
  }): Promise<{ options: unknown; challenge: string }>;
  verifyRegistration(i: { response: unknown; challenge: string; origin: string; rpId: string }): Promise<
    Outcome<{ credentialId: string; publicKey: Uint8Array; signCount: number; transports: string[]; attachment: "platform" | "cross-platform" | null }>
  >;
  /** With no `allow`, any discoverable credential of the RP may answer (sign-in). */
  authenticationOptions(i: { rpId: string; allow?: string[] }): Promise<{ options: unknown; challenge: string }>;
  /**
   * Checks the assertion against the stored credential (`credential.signCount` is the stored counter). Only once the
   * signature verifies, a counter that does not increase while either counter is non-zero (a cloned key, D14) is
   * `rejected("COUNTER_REGRESSED")`; the caller alerts on it. `signCount` is the authenticator's new counter and
   * `userHandle` the `user.id` given at registration (null when the authenticator sent none).
   */
  verifyAuthentication(i: {
    response: unknown;
    challenge: string;
    origin: string;
    rpId: string;
    credential: { id: string; publicKey: Uint8Array; signCount: number };
  }): Promise<Outcome<{ signCount: number; userHandle: string | null }>>;
}

/** A hint from a provider webhook: it says where to look, never what to credit. */
export type ProviderHint =
  | { kind: "deposit"; chain: Chain; txHash: string }
  | { kind: "payment_status"; reference: string };
