import type { AccountKind, ChainAddress, JournalDraft, Usd } from "@settle/contracts";

export type LedgerEntryLine = {
  entryId: string;
  kind: JournalDraft["kind"];
  /** Net effect of the entry on this account's display balance (positive increases it). */
  amount: bigint;
  createdAt: Date;
  cause: Record<string, string>;
};

export interface LedgerRepo {
  /** Creates the account if missing; throws if it exists with a different kind. */
  ensureAccount(key: string, kind: AccountKind): Promise<void>;
  /** Idempotent on `idempotencyKey`. Every posting's account must already exist. */
  post(d: JournalDraft): Promise<{ entryId: string; created: boolean }>;
  /** Display balance (positive in the account's normal side). Throws for an unknown account. */
  balance(key: string): Promise<bigint>;
  /** Most recent first. */
  entriesFor(key: string, limit: number): Promise<LedgerEntryLine[]>;
}

export interface OutboxRepo {
  /**
   * Enqueues `payload` for `topic`, in the caller's transaction: it is delivered only if that
   * transaction commits. `key` is unique per topic; a duplicate enqueue is a no-op (the first
   * payload wins). `payload` is stored as JSON: pass JSON-safe values only. bigint values must be
   * stringified by the caller; enqueue throws on a bigint rather than lose precision. Due at
   * `availableAt` (default: now, in database time).
   */
  enqueue(m: { topic: string; key: string; payload: unknown; availableAt?: Date }): Promise<void>;
}

export type ContactRef = { kind: "email" | "phone"; value: string };

/** Outcome of spending one verification attempt on a contact's latest unused sign-in code. */
export type CodeAttempt =
  | { status: "none" }
  | { status: "expired" }
  /** The code has used all its attempts (or was consumed concurrently): even the right code fails. */
  | { status: "dead" }
  | { status: "attempt"; codeId: string; codeHmac: string };

export interface IdentityRepo {
  /**
   * All-or-nothing rate limit, in the caller's transaction: if every bucket has fewer than `limit`
   * events in `(now - windowMs, now]`, records one event in each and returns true; otherwise
   * records nothing and returns false. Serialised per bucket.
   */
  consumeRate(buckets: Array<{ bucket: string; limit: number; windowMs: number }>, now: Date): Promise<boolean>;
  insertCode(c: { contact: ContactRef; codeHmac: string; expiresAt: Date; now: Date }): Promise<void>;
  /** Atomically counts one attempt (`attempts = attempts + 1`) against the latest unused code, if it is live. */
  takeAttempt(contact: ContactRef, now: Date): Promise<CodeAttempt>;
  /** Marks every unused code of the contact used. Returns false if `codeId` was already used. */
  consumeCodes(contact: ContactRef, codeId: string, now: Date): Promise<boolean>;
  findUserIdByContact(contact: ContactRef): Promise<string | null>;
  createSession(s: { userId: string; tokenSha256: string; userAgent: string; now: Date; expiresAt: Date }): Promise<{ sessionId: string }>;
  /** Null when unknown, revoked or expired at `now`. */
  findSession(tokenSha256: string, now: Date): Promise<{ userId: string; sessionId: string } | null>;
  revokeSession(sessionId: string, now: Date): Promise<void>;
  createSignupTicket(t: { tokenSha256: string; contact: ContactRef; expiresAt: Date }): Promise<void>;
}

export type WalletStatus = "pending" | "ready" | "needs_review";

/** Writes that can lose a uniqueness race report it as `false` (the transaction stays usable) instead of throwing. */
export interface AccountRepo {
  /** Marks a live (unused, unexpired) ticket used and returns its contact; null if unknown, used or expired. */
  consumeSignupTicket(tokenSha256: string, now: Date): Promise<ContactRef | null>;
  /** False if the username is taken. Waits for a concurrent holder of the same username to finish. */
  insertUser(u: { id: string; username: string; displayName: string; now: Date }): Promise<boolean>;
  /** False if the contact already belongs to a user. */
  insertContact(c: { userId: string; contact: ContactRef }): Promise<boolean>;
  insertBankAccount(b: {
    userId: string;
    bankCode: string;
    accountNumber: string;
    accountName: string;
    verified: boolean;
    now: Date;
  }): Promise<void>;
  /** Cheap read-only check: the ticket exists, is unused and unexpired at `now`. Does not consume it. */
  ticketIsLive(tokenSha256: string, now: Date): Promise<boolean>;
  getWalletTarget(userId: string): Promise<{ username: string; walletStatus: WalletStatus; hasWallet: boolean } | null>;
  /** Never changes a `ready` wallet: a late writer cannot downgrade it. */
  setWalletStatus(userId: string, status: WalletStatus): Promise<void>;
  /**
   * Idempotent per user: an existing identical wallet is kept. Throws if the user's stored wallet,
   * or the provider account, differs, or if any address already belongs to another user (the
   * caller's transaction must then roll back). Addresses must already be normalised.
   */
  insertWallet(w: {
    userId: string;
    provider: string;
    providerAccountId: string;
    addresses: Array<{ chain: string; address: string }>;
    now: Date;
  }): Promise<void>;
}

export type LinkStatus = "open" | "paid" | "closed";

/** A `null` slug is the user's default link `settleme.cash/<username>`. */
export type PaymentLink = {
  id: string;
  userId: string;
  slug: string | null;
  amount: Usd | null;
  note: string | null;
  expiresAt: Date | null;
  status: LinkStatus;
};

export type IntentRecord = {
  id: string;
  userId: string;
  linkId: string | null;
  payerName: string;
  note: string | null;
  amount: Usd;
  createdAt: Date;
  expiresAt: Date;
};

export interface LinkRepo {
  findPayee(username: string): Promise<{ userId: string; walletStatus: WalletStatus } | null>;
  /** Every stored deposit address of the user, for all chains. Callers filter to what payers may use. */
  walletAddresses(userId: string): Promise<ChainAddress[]>;
  /** False if the user already has a link with this slug (the transaction stays usable). */
  insertLink(l: PaymentLink & { slug: string; createdAt: Date }): Promise<boolean>;
  /** Most recent first. */
  listLinks(userId: string): Promise<PaymentLink[]>;
  /** Null unless the link exists and belongs to `userId`. */
  getLink(userId: string, linkId: string): Promise<PaymentLink | null>;
  /** "closed" also when it was already closed; "not_open" for a paid link; "not_found" if absent or not the user's. */
  closeLink(userId: string, linkId: string): Promise<"closed" | "not_open" | "not_found">;
  /** Takes a transaction-scoped advisory lock for the payee's intents; later callers wait for commit. */
  lockIntents(userId: string): Promise<void>;
  /** Open intents whose window has not ended at `now`. */
  countLiveIntents(userId: string, now: Date): Promise<number>;
  insertIntent(i: IntentRecord): Promise<void>;
}

export interface Repos {
  accounts: AccountRepo;
  links: LinkRepo;
  ledger: LedgerRepo;
  outbox: OutboxRepo;
  identity: IdentityRepo;
}

/** One transaction per `run`: READ COMMITTED plus explicit locks. Rolls back if `fn` throws. */
export interface UnitOfWork {
  run<T>(fn: (r: Repos) => Promise<T>): Promise<T>;
}
