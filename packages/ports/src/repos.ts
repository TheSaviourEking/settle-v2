import type { AccountKind, AdminRole, Asset, Chain, ChainAddress, ConfigKind, ConfigValue, JournalDraft, Ngn, PayoutState, ProviderPayoutStatus, RecoveryStep, TransferState, Usd, Versioned, JournalKind } from "@settle/contracts";
import type { SanctionsListVersion } from "./providers.js";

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
  /** Whether the account exists. */
  exists(key: string): Promise<boolean>;
  /** A stored entry as posted (kind, key, cause, postings in account-key order), or null. */
  entry(entryId: string): Promise<JournalDraft | null>;
  /** Display balance (positive in the account's normal side). Throws for an unknown account. */
  balance(key: string): Promise<bigint>;
  /**
   * Holds the account's debit lock until the transaction ends: two transactions that check a balance before taking
   * from it (an account with no user row to lock, such as `settle:suspense`) run one after the other.
   */
  lockForDebit(key: string): Promise<void>;
  /** Most recent first. */
  entriesFor(key: string, limit: number): Promise<LedgerEntryLine[]>;
}

/** The longest an outbox message may be deferred in one step (24 h). A job that must wait longer defers again. */
export const OUTBOX_MAX_DEFER_MS = 86_400_000;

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

export type StepUpPurpose = "cash_out" | "send" | "withdraw" | "add_withdraw_address";
export type StepUpKey = { userId: string; purpose: StepUpPurpose; subjectId: string };

/** One session as stored, live or not. Never carries the session's own token or its hash. */
export type SessionRecord = {
  sessionId: string;
  userId: string;
  userAgent: string;
  deviceSha256: string | null;
  notMeSha256: string | null;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
};

export interface IdentityRepo {
  /**
   * All-or-nothing rate limit, in the caller's transaction: if every bucket has fewer than `limit`
   * events in `(now - windowMs, now]`, records one event in each and returns true; otherwise
   * records nothing and returns false. Serialised per bucket.
   */
  consumeRate(buckets: Array<{ bucket: string; limit: number; windowMs: number }>, now: Date): Promise<boolean>;
  /** Marks one event of `bucket` recorded at `at` refunded, so it no longer counts (a send that failed must not count against the person). */
  refundRate(bucket: string, at: Date): Promise<void>;
  /** Marks one code used. False if it was already used. */
  consumeCode(codeId: string, now: Date): Promise<boolean>;
  /** Returns the new code's id. */
  insertCode(c: { contact: ContactRef; codeHmac: string; expiresAt: Date; now: Date }): Promise<string>;
  /** Atomically counts one attempt (`attempts = attempts + 1`) against the latest unused code, if it is live. */
  takeAttempt(contact: ContactRef, now: Date): Promise<CodeAttempt>;
  /** Marks every unused code of the contact used. Returns false if `codeId` was already used. */
  consumeCodes(contact: ContactRef, codeId: string, now: Date): Promise<boolean>;
  /** Returns the new step-up code's id. */
  insertStepUp(c: { userId: string; purpose: StepUpPurpose; subjectId: string; codeHmac: string; expiresAt: Date; now: Date }): Promise<string>;
  /** Atomically counts one attempt against the latest unused step-up code for this user, purpose and subject, if it is live. */
  takeStepUpAttempt(k: StepUpKey, now: Date): Promise<CodeAttempt>;
  /**
   * Gives back the attempt `takeStepUpAttempt` just took, in the same transaction, when the code
   * matched: only wrong guesses count. The row lock taken by the attempt is still held, so concurrent
   * guesses stay serialised and counted.
   */
  returnStepUpAttempt(codeId: string): Promise<void>;
  /** Marks the step-up code used if it is still unused and unexpired at `now`. False otherwise. */
  consumeStepUpCode(codeId: string, now: Date): Promise<boolean>;
  /**
   * The contact's user, or null. When found, holds that user's row `FOR SHARE` until the transaction ends, so a
   * concurrent contact change or "It wasn't me" (which take it `FOR NO KEY UPDATE`) waits for this sign-in to commit
   * and its `revokeAllSessions` sees the new session; a sign-in that waited on one sees the contact gone.
   * Sign-in must call `createSession` in the same transaction.
   */
  findUserIdByContact(contact: ContactRef): Promise<string | null>;
  createSession(s: {
    /** Given when something derived from the id is stored with the row. */
    sessionId?: string | undefined;
    userId: string;
    tokenSha256: string;
    userAgent: string;
    deviceSha256?: string | undefined;
    /** The hash of the token in this sign-in's notice ("Sign it out"). */
    notMeSha256?: string | undefined;
    now: Date;
    expiresAt: Date;
  }): Promise<{ sessionId: string }>;
  /** Null when unknown, revoked or expired at `now`. */
  findSession(tokenSha256: string, now: Date): Promise<{ userId: string; sessionId: string } | null>;
  /** False if it was already revoked (a concurrent revoke is waited for) or is unknown. */
  revokeSession(sessionId: string, now: Date): Promise<boolean>;
  /**
   * Remembers a browser for a user. `known`: it was there already (a concurrent insert of the same one is waited for,
   * so only one caller is ever told otherwise). `first`: the user had none at all. `new`: the user had others, or had
   * forgotten this one (which it now remembers again).
   */
  recordDevice(userId: string, deviceSha256: string, now: Date): Promise<"known" | "first" | "new">;
  /** Marks one browser forgotten: its next sign-in is announced. The row stays. */
  forgetDevice(userId: string, deviceSha256: string, now: Date): Promise<void>;
  /** The same for every browser of the user. */
  forgetDevices(userId: string, now: Date): Promise<void>;
  deviceForgotten(userId: string, deviceSha256: string): Promise<boolean>;
  /** Revokes every session of the user from that browser that is live at `now`; returns their ids. */
  revokeDeviceSessions(userId: string, deviceSha256: string, now: Date): Promise<string[]>;
  sessionById(sessionId: string): Promise<SessionRecord | null>;
  sessionByNotMe(notMeSha256: string): Promise<SessionRecord | null>;
  createSignupTicket(t: { tokenSha256: string; contact: ContactRef; expiresAt: Date }): Promise<void>;
}

export type WalletStatus = "pending" | "ready" | "needs_review";

/** What cash-out needs to know about the user. `frozenAt` is set by "It wasn't me" until ops unfreezes. */
export type CashoutProfile = { tier: number; walletStatus: WalletStatus; moneyOutLockedUntil: Date | null; frozenAt: Date | null };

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
  /** The user's bank accounts, oldest first, with plaintext numbers (persistence decrypts them). */
  listBankAccounts(userId: string): Promise<Array<{ bankCode: string; accountNumber: string; accountName: string; verified: boolean }>>;
  /** The user's verified bank accounts, oldest first. Never carries the account number. */
  listBankAccountsPublic(userId: string): Promise<Array<{ id: string; bankCode: string; accountName: string; last4: string }>>;
  /** One of the user's own verified accounts for a quote: the same lookup as `bankAccountForPayout`, but the number is never opened. */
  bankAccountForQuote(userId: string, id: string): Promise<{ id: string; bankCode: string; accountName: string; last4: string } | null>;
  /** One of the user's own verified accounts with its number opened, for a payout. Null if it is unknown, unverified or another user's. */
  bankAccountForPayout(userId: string, id: string): Promise<{ id: string; bankCode: string; accountName: string; last4: string; accountNumber: string } | null>;
  /** Cheap read-only check: the ticket exists, is unused and unexpired at `now`. Does not consume it. */
  ticketIsLive(tokenSha256: string, now: Date): Promise<boolean>;
  /** The signed-in user's own profile. Null if the user does not exist. */
  getProfile(userId: string): Promise<{ username: string; displayName: string; tier: number; walletStatus: WalletStatus } | null>;
  /** When the user signed up. Null if the user does not exist. */
  signedUpAt(userId: string): Promise<Date | null>;
  /**
   * The same as `getCashoutProfile`, but takes the user's row lock (`SELECT ... FOR NO KEY UPDATE`) for the
   * rest of the transaction: the per-user mutex that serialises confirming cash-outs. Take it first.
   */
  lockCashoutProfile(userId: string): Promise<CashoutProfile | null>;
  /** What cash-out needs to know about the user. Null if the user does not exist. */
  getCashoutProfile(userId: string): Promise<CashoutProfile | null>;
  /**
   * What a public page may show about a username (already lowercased): the name, the join time, the verified-bank
   * flag, the two privacy switches and, only when `showPaymentsReceived`, the receipt count (null when hidden).
   * Read column by column: no contact, bank detail, wallet or balance is selected.
   */
  getPublicProfile(username: string): Promise<{
    username: string;
    displayName: string;
    createdAt: Date;
    /** Read only to answer whether the identity is verified (Tier 2 or above); the number itself is never shown. */
    tier: number;
    verifiedBank: boolean;
    showMemberSince: boolean;
    showPaymentsReceived: boolean;
    paymentsReceived: number | null;
  } | null>;
  getPrivacy(userId: string): Promise<Privacy | null>;
  /** Changes only the switches given; returns the result. Null if the user does not exist. */
  setPrivacy(userId: string, change: Partial<Privacy>): Promise<Privacy | null>;
  /** The person's notification switches, or null when they have never changed one. */
  getNotificationPrefs(userId: string): Promise<NotificationPrefs | null>;
  /** Changes only the switches given (a first write takes the defaults for the rest); returns them all. */
  setNotificationPrefs(userId: string, change: Partial<NotificationPrefs>, now: Date): Promise<NotificationPrefs>;
  /** Where to reach the user: their email if they have one, else their phone. Null if they have no contact. */
  contactOf(userId: string): Promise<ContactRef | null>;
  /** Every way to reach the user, at most one per kind: email first, then phone. For security notices. */
  contactsOf(userId: string): Promise<ContactRef[]>;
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
  /**
   * Makes `value` the user's only contact of `kind`; the other kind is untouched. False, changing nothing,
   * if another user holds the contact. Idempotent when it is already the user's.
   * Takes the user's row lock (`FOR NO KEY UPDATE`) first. completeRecovery and "It wasn't me" must take that lock
   * (`lockCashoutProfile`, or this call) **before** reading the old-contacts snapshot (`contactsOf`), and must
   * call this (or `restoreContacts`) **before** `revokeAllSessions`, so a sign-in in flight is waited for.
   */
  replaceContact(userId: string, kind: ContactRef["kind"], value: string): Promise<boolean>;
  /**
   * The kinds of `contacts` that a user other than `userId` holds now. A plain read: it takes no lock (unlike
   * `IdentityRepo.findUserIdByContact`), so it is safe under the user-row lock.
   */
  kindsHeldByOthers(userId: string, contacts: ContactRef[]): Promise<Array<ContactRef["kind"]>>;
  /**
   * Makes `contacts` the user's contacts: every other contact of the user is removed. A contact another user
   * holds by now is skipped. Answers the kinds of the contacts it skipped (empty: every one was restored), so a
   * caller never writes to a contact that is someone else's now.
   * Takes the user's row lock (`FOR NO KEY UPDATE`) first; call it before `revokeAllSessions` (see `replaceContact`).
   */
  restoreContacts(userId: string, contacts: ContactRef[]): Promise<Array<ContactRef["kind"]>>;
  /** Revokes every session of the user that is not revoked yet, at `at`. Returns how many. Call it after the contact change, under the user's row lock. */
  revokeAllSessions(userId: string, at: Date): Promise<number>;
  /**
   * Freezes (`at`) or unfreezes (`null`) the user. False if the user does not exist. Only the owner (the ops CLI)
   * may unfreeze: for the app role, `null` on a frozen user throws (a database trigger refuses it).
   */
  setFrozen(userId: string, at: Date | null): Promise<boolean>;
  /**
   * `money_out_locked_until = max(existing, until)`: a lock is never shortened. A database trigger refuses any
   * app-role write that would move the lock earlier or clear it; only the owner may.
   */
  extendMoneyOutLock(userId: string, until: Date): Promise<void>;
  setTier(userId: string, tier: 1 | 2 | 3): Promise<void>;
  /** When the person last confirmed their contacts are still theirs. */
  setRecoveryChecked(userId: string, at: Date): Promise<void>;
}

export type Privacy = { showMemberSince: boolean; showPaymentsReceived: boolean };

/** Which messages a person wants. Money and security messages have no switch. `hideAmounts` is for lock screens. */
export type NotificationPrefs = { requests: boolean; limits: boolean; statement: boolean; hideAmounts: boolean };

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
  /** The Settle user this request is addressed to, or null for an ordinary link. */
  requestedFrom: string | null;
};

/** A request the user made, with who it is for. `paidAt` is when the money was credited. */
export type SentRequestRow = PaymentLink & {
  createdAt: Date;
  requestee: { username: string; displayName: string } | null;
  paidAt: Date | null;
};

/** A request addressed to the user. */
export type ForYouRow = { id: string; from: { username: string; displayName: string }; amount: Usd; note: string | null; expiresAt: Date | null };

/** What the notice for a request needs, read when it is sent. */
export type RequestNotice = {
  requestedFrom: string;
  requesterName: string;
  amount: Usd;
  note: string | null;
  status: LinkStatus;
  expiresAt: Date | null;
  dismissedAt: Date | null;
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
  /** Like `getLink`, holding the row (`FOR UPDATE`) until the transaction ends, so concurrent confirms for one request run one at a time. */
  getLinkForUpdate(userId: string, linkId: string): Promise<PaymentLink | null>;
  /** Null unless the user has a link with this slug. */
  getLinkBySlug(userId: string, slug: string): Promise<PaymentLink | null>;
  /** "closed" also when it was already closed; "not_open" for a paid link; "not_found" if absent or not the user's. */
  closeLink(userId: string, linkId: string): Promise<"closed" | "not_open" | "not_found">;
  /** The user a request would go to. Null if the username is unknown. */
  findRequestee(username: string): Promise<{ userId: string; displayName: string } | null>;
  /** Takes a transaction-scoped advisory lock for the requester's open requests; later callers wait for commit. */
  lockRequests(userId: string): Promise<void>;
  /** The requester's requests that are still open and unexpired at `now`. */
  countOpenRequests(requesterId: string, now: Date): Promise<number>;
  /** The requester's requests to one person made at or after `since`, in any status (closing one does not undo the ask). */
  countRequestsTo(requesterId: string, requesteeId: string, since: Date): Promise<number>;
  /** The user's fixed-amount links (requests), newest first, with the requested user and when each was paid. */
  listSentRequests(userId: string): Promise<SentRequestRow[]>;
  /** Requests addressed to the user that are open, unexpired at `now` and not dismissed, newest first. */
  listForYou(userId: string, now: Date): Promise<ForYouRow[]>;
  /** Hides the request from the requested user's "For you". False unless the link is requested from `userId`. Idempotent; the link stays payable. */
  dismissRequest(userId: string, linkId: string, now: Date): Promise<boolean>;
  /** Null unless the link is a request addressed to a user. */
  requestNotice(linkId: string): Promise<RequestNotice | null>;
  /** Takes a transaction-scoped advisory lock for the payee's intents; later callers wait for commit. */
  lockIntents(userId: string): Promise<void>;
  /** Open intents whose window has not ended at `now`. */
  countLiveIntents(userId: string, now: Date): Promise<number>;
  insertIntent(i: IntentRecord): Promise<void>;
  /** The link `slug` of the user named `username` (already lowercased). Null if either is unknown: another user's slug never matches. */
  findPublicLink(username: string, slug: string): Promise<{ amount: Usd | null; note: string | null; status: LinkStatus; expiresAt: Date | null } | null>;
  /** Public status of one intent: waiting until a deposit matched it and produced a receipt. Null if unknown. */
  intentStatus(intentId: string): Promise<{ status: "waiting" | "received"; receiptSerial?: string } | null>;
}

export interface WebhookRepo {
  /**
   * Stores one inbound webhook exactly as received. `ON CONFLICT (body_sha256) DO NOTHING`: false
   * when an identical body is already stored. The app role can never update or delete these rows.
   */
  storeInbound(w: { source: string; raw: Uint8Array; signature: string | null; bodySha256: string; receivedAt: Date }): Promise<string | null>;
}

/** Who a deposit address belongs to, and the wallet that holds the funds. */
export type AddressOwner = { address: string; userId: string; provider: string; providerAccountId: string };

export type DepositStatus = "credited" | "unsupported";

export type DepositRecord = {
  id: string;
  chain: Chain;
  /** Normalised: lowercased on EVM chains. */
  txHash: string;
  logIndex: number;
  userId: string;
  /** Normalised (normalizeAddress). */
  toAddress: string;
  tokenContract: string;
  asset: Asset | null;
  rawAmount: bigint;
  amount: Usd | null;
  status: DepositStatus;
  /** The journal entry's idempotency key; set exactly when `status` is "credited". */
  entryKey: string | null;
  /** Paid from a Settle user's own wallet (a send). Fixed when recorded; false if omitted. */
  fromSettle?: boolean;
  createdAt: Date;
};

/** An open intent a deposit may match. */
export type MatchCandidate = {
  id: string;
  linkId: string | null;
  payerName: string;
  amount: Usd;
  createdAt: Date;
  expiresAt: Date;
};

export type ReceiptRecord = {
  id: string;
  serial: string;
  depositId: string;
  userId: string;
  linkId: string | null;
  intentId: string | null;
  payerName: string | null;
  amount: Usd;
  /** The send this receipt is for; null (or omitted) for any other payment. */
  transferId?: string | null;
  createdAt: Date;
};

/** A Settle-origin deposit no send has linked, as the poll's sweep sees it. */
export type UnlinkedSettleDeposit = { id: string; chain: Chain; txHash: string; userId: string; toAddress: string; amount: Usd; createdAt: Date };

/** Public receipt data only: no internal ids, addresses, hashes or bank details. */
export type PublicReceipt = {
  serial: string;
  amount: Usd;
  /** As stated by the payer; null when the deposit matched no intent. */
  payerName: string | null;
  recipient: { username: string; displayName: string };
  createdAt: Date;
};

export type ActivityItem = {
  serial: string;
  amount: Usd;
  payerName: string | null;
  /** The Settle user whose send this receipt is for; null for any other payment. */
  from: { username: string; displayName: string } | null;
  createdAt: Date;
};
/** A position in a user's activity: the last item's `createdAt` and `serial` (serials are unique). */
export type ActivityCursor = { at: Date; serial: string };

/** A stored deposit, as `depositByTx` finds it. */
export type DepositByTx = { id: string; userId: string; amount: Usd | null; status: DepositStatus; transferId: string | null };

/** Writes that can lose a uniqueness race report it as `false` (the transaction stays usable) instead of throwing. */
export interface DepositRepo {
  /** Owners of the given addresses on `chain` (addresses must already be normalised). Unknown addresses are omitted. */
  ownersOf(chain: Chain, addresses: string[]): Promise<AddressOwner[]>;
  /** Every stored deposit address on `chain`. */
  addressesOn(chain: Chain): Promise<string[]>;
  /**
   * INSERT ... ON CONFLICT (chain, tx_hash, log_index) DO NOTHING. `created: false` if that
   * transfer is already recorded (a concurrent inserter is waited for), with the stored status.
   * A credited row commits only together with the journal entry named by `entryKey`.
   */
  insertDeposit(d: DepositRecord): Promise<{ created: boolean; status: DepositStatus }>;
  /**
   * The deposit of this chain transfer if it is money received from outside Settle, as `receivedSince` counts it:
   * credited, not from a Settle wallet, linked to no send and no payout. Null otherwise, or if unknown.
   */
  receivedCredit(chain: Chain, txHash: string, logIndex: number): Promise<{ id: string; userId: string; amount: Usd; createdAt: Date } | null>;
  /** The user's open intents for exactly `amount`, excluding those on a link that is not open (any window: the caller applies matchIntent). */
  openIntents(userId: string, amount: Usd): Promise<MatchCandidate[]>;
  /**
   * Points the deposit at the payout it refunds, if it points nowhere yet. False if it is already linked
   * (a concurrent linker is waited for). Set once: a trigger refuses re-pointing or clearing it.
   */
  linkPayout(depositId: string, payoutId: string): Promise<boolean>;
  /**
   * The user's oldest credited base USDC deposit created after `after`, of at least `minAmount`, linked to
   * no payout or send, not paid from a Settle wallet, and not claimed by a payer's intent: a refund that landed before its payout was known
   * to be coming back.
   */
  findUnlinkedRefund(userId: string, after: Date, minAmount: Usd): Promise<{ id: string; amount: Usd } | null>;
  /** The payout a deposit is linked to, or null (also for an unknown deposit). */
  payoutOf(depositId: string): Promise<string | null>;
  /**
   * Points the deposit at the send it credits, if it points nowhere yet. False if it is already linked.
   * Set once: a trigger refuses re-pointing or clearing it.
   */
  linkTransfer(depositId: string, transferId: string): Promise<boolean>;
  /**
   * The deposit of `chain`/`txHash` to `toAddress` (both normalised), or null. A transaction can carry several
   * transfers, so the destination picks the one; the lowest log index wins.
   */
  depositByTx(chain: Chain, txHash: string, toAddress: string): Promise<DepositByTx | null>;
  /**
   * Fills the receipt's payer name (the sender's) for the deposit, only if it has none. False if the
   * receipt does not exist yet or already carries a name. Receipts have no repo of their own: they live here.
   */
  fillPayerName(depositId: string, name: string): Promise<boolean>;
  /**
   * Holds a transaction-scoped lock on `chain`/`txHash` until this transaction ends. The deposit side and the
   * send side of one transaction take it before looking for each other, so whichever runs second sees what the
   * first committed and a send's deposit is always linked.
   */
  lockTx(chain: Chain, txHash: string): Promise<void>;
  /** The receipt of a deposit (its serial and payer name), or null if it has none yet. */
  receiptOf(depositId: string): Promise<{ serial: string; payerName: string | null } | null>;
  /**
   * What the "you were paid" email adds to a deposit's receipt: its serial and time, the note of the payment link it
   * paid, and the username of the Settle user who sent it. Null without a receipt.
   */
  receiptDetails(depositId: string): Promise<{ serial: string; note: string | null; senderUsername: string | null; sendNote: string | null; createdAt: Date } | null>;
  /** The serial of the recipient's receipt for a send, or null while there is none. */
  receiptOfTransfer(transferId: string): Promise<string | null>;
  /**
   * Credited Settle-origin deposits with no linked send, no receipt and not yet raised to a person, oldest first.
   */
  listUnlinkedSettleDeposits(limit: number): Promise<UnlinkedSettleDeposit[]>;
  /** Sets `review_flagged_at` if it is null. False if it was already set. */
  markDepositReviewFlagged(depositId: string, now: Date): Promise<boolean>;
  /** `status = 'matched' WHERE status = 'open'`. False if another transaction matched (or expired) it first. */
  claimIntent(intentId: string): Promise<boolean>;
  /** Marks the link paid if it is open and has a fixed amount; otherwise leaves it. */
  markFixedLinkPaid(linkId: string): Promise<void>;
  /** False if the serial is taken (the caller retries with a new one). */
  insertReceipt(r: ReceiptRecord): Promise<boolean>;
  findReceipt(serial: string): Promise<PublicReceipt | null>;
  /**
   * Without `after`: newest first by (created_at DESC, serial DESC). With `after`: rows with
   * (created_at, serial) > (after.at, after.serial), ascending, for forward paging without skips.
   */
  listReceipts(userId: string, opts: { after?: ActivityCursor; limit: number }): Promise<ActivityItem[]>;
  /** Every transfer up to and including this block has been hinted; null before the first poll. */
  cursor(chain: Chain): Promise<bigint | null>;
  /** Sets the cursor to max(current, block): it never moves backwards. */
  advanceCursor(chain: Chain, block: bigint): Promise<void>;
}

/** Tables the retention loop may purge. */
export type RetentionKind = "rate_events" | "sign_in_codes" | "step_up_codes" | "sessions" | "recovery_attempts" | "recon_observations";

/** Operational state: liveness probes, worker heartbeats and data retention. */
export interface OpsRepo {
  /** Makes Postgres cancel any statement or lock wait in this transaction after `ms` (`set local`), so an abandoned probe frees its connection. */
  limitTime(ms: number): Promise<void>;
  /** `select 1`: proves the database answers. */
  ping(): Promise<void>;
  /** Upserts the named loop's last-tick time. */
  heartbeat(name: string, at: Date): Promise<void>;
  /** Last tick of every loop that has ticked. */
  heartbeats(): Promise<Record<string, Date>>;
  /**
   * Sets the named time to `at` only if it is `gapMs` or more before it (or was never set), and says whether it did:
   * of callers at the same moment, one wins. For work that all workers together may do once per `gapMs`.
   */
  claimSlot(name: string, at: Date, gapMs: number): Promise<boolean>;
  /**
   * Deletes up to `limit` rows of `kind` older than `cutoff` (rate_events: `at`; sign_in_codes and step_up_codes: `expires_at`;
   * sessions: `revoked_at` or `expires_at`; recovery_attempts: `expires_at`, except an `awaiting_review` attempt whose
   * document check is still undecided; recon_observations: `at`). Returns how many were deleted.
   */
  purgeBatch(kind: RetentionKind, cutoff: Date, limit: number): Promise<number>;
}

/** One journal entry as it touched one person, read for a monthly statement. */
export type StatementEntry = {
  kind: JournalKind;
  /** What it did to the person's money, available plus reserved: positive in, negative out. */
  net: bigint;
  payoutId: string | null;
  transferKind: "send" | "withdraw" | null;
  /** `laterMonth`: the cash-out it is money back of was made before this month and is in the books as sent after it. */
  deposit: { fromPerson: boolean; refundOf: { payoutId: string; amount: bigint; leftBefore: boolean; laterMonth?: boolean } | null } | null;
};

/** Monthly statements, read from the ledger and never from the balance mirror. Times are the entries' ledger times. */
export interface StatementRepo {
  /** When the account was made, or null when there is none. */
  accountCreatedAt(userId: string): Promise<Date | null>;
  /** The person's money, available plus reserved, from every entry before `before`. */
  balanceBefore(userId: string, before: Date): Promise<bigint>;
  /** Every entry on the person's accounts in [`start`, `end`), oldest first. */
  entries(userId: string, start: Date, end: Date): Promise<StatementEntry[]>;
  /**
   * Up to `limit` people to tell about `month`, whose range is [`start`, `end`): money came in or went out, they have
   * an email, statements are on, and `topic` holds no message keyed `statement:{userId}:{month}`.
   */
  recipients(i: { topic: string; month: string; start: Date; end: Date; limit: number }): Promise<string[]>;
}

export interface ConfigRepo {
  /** The highest version of `kind` whose `effectiveFrom` is at or before `at`. Throws `ConfigMissingError` if none. */
  effective<K extends ConfigKind>(kind: K, at: Date): Promise<Versioned<ConfigValue<K>>>;
  /**
   * Exactly `version` of `kind`, whether or not it is in effect. Throws `ConfigMissingError` if it does not exist. A
   * version stored before a key was added reads that key as the default its migration seeded (`CONFIG_READ_SHAPES`).
   */
  atVersion<K extends ConfigKind>(kind: K, version: number): Promise<Versioned<ConfigValue<K>>>;
  /**
   * Appends the next version of `kind` (validated against its shape). The app role cannot do this: only the owner
   * CLI (`pnpm config:set`) and the admin role (the console), both through `setConfig`.
   */
  insert<K extends ConfigKind>(
    kind: K,
    value: ConfigValue<K>,
    meta: { effectiveFrom: Date; actor: string; reason: string; now: Date },
  ): Promise<{ version: number }>;
  /** The newest `limit` versions of `kind`, newest first, as stored (not re-parsed), with who set each, why and when. */
  history(kind: ConfigKind, limit: number): Promise<Array<Versioned<unknown> & { effectiveFrom: Date; actor: string; reason: string; createdAt: Date }>>;
  /**
   * The version of `kind` scheduled for later: the highest version, when its `effectiveFrom` is after `now`. A version
   * superseded by a higher one is never pending (`effective` picks the highest version). Null when nothing is scheduled.
   */
  pendingScheduled(kind: ConfigKind, now: Date): Promise<{ version: number; effectiveFrom: Date } | null>;
  /** Serialises writers of `kind` until the transaction ends, so what was checked before `insert` still holds at it. */
  lockKind(kind: ConfigKind): Promise<void>;
}

/** A cash-out quote as stored: the exact figures the person was shown, and the config versions they were decided under. */
export type PayoutQuoteRecord = {
  id: string;
  userId: string;
  bankAccountId: string;
  amountUsd: Usd;
  feeBps: number;
  feeUsd: Usd;
  providerRate: string;
  effectiveRate: string;
  ngnGrossKobo: Ngn;
  feeNgnKobo: Ngn;
  ngnNetKobo: Ngn;
  expiresAt: Date;
  providerExpiresAt: Date;
  feeVersion: number;
  riskVersion: number;
  limitsVersion: number;
  createdAt: Date;
};

export type FundingMode = "deposit_address" | "from_account";

/** What confirming a quote writes: who, how much and under which config. Never changes afterwards. */
export type NewPayout = {
  id: string;
  userId: string;
  serial: string;
  quoteId: string;
  bankAccountId: string;
  /** What the person sees of the account ("GTBank ···6789"): never the number. */
  bankLabel: string;
  amountUsd: Usd;
  feeUsd: Usd;
  feeBps: number;
  ngnNetKobo: Ngn;
  effectiveRate: string;
  fundingMode: FundingMode;
  feeVersion: number;
  riskVersion: number;
  limitsVersion: number;
  createdAt: Date;
};

/** What moves as a payout progresses (the columns the app role may update). */
export type PayoutPatch = Partial<{
  state: PayoutState;
  providerStatus: ProviderPayoutStatus | null;
  ngnOutKobo: Ngn | null;
  depositAddress: string | null;
  depositAmountUsd: Usd | null;
  depositExpiresAt: Date | null;
  fundingFromBlock: bigint | null;
  transferRef: string | null;
  transferTxHash: string | null;
  failureReason: string | null;
  initiatedAt: Date | null;
  fundedAt: Date | null;
  completedAt: Date | null;
  slowNotifiedAt: Date | null;
}>;

export type PayoutRecord = NewPayout & {
  state: PayoutState;
  stateVersion: number;
  providerStatus: ProviderPayoutStatus | null;
  ngnOutKobo: Ngn | null;
  depositAddress: string | null;
  depositAmountUsd: Usd | null;
  depositExpiresAt: Date | null;
  fundingFromBlock: bigint | null;
  transferRef: string | null;
  transferTxHash: string | null;
  failureReason: string | null;
  initiatedAt: Date | null;
  fundedAt: Date | null;
  completedAt: Date | null;
  slowNotifiedAt: Date | null;
  /** Where the late funding watch's next chain scan starts; null until its first scan. */
  lateScanFromBlock: bigint | null;
  updatedAt: Date;
};

/** A position in a `listActive` sweep: the last payout seen. */
export type PayoutCursor = { updatedAt: Date; id: string };
/** A set of `failure_reason` values: exact values, and literal prefixes such as `transfer_rejected:`. */
export type FailureReasons = { exact: readonly string[]; prefixes: readonly string[] };

export type PayoutActivityItem = { serial: string; amount: Usd; bankLabel: string; state: PayoutState; createdAt: Date };

/** Writes that can lose a uniqueness race report it as `false` (the transaction stays usable) instead of throwing. */
export interface PayoutRepo {
  /** Total of the user's payouts created at or after `since` that are not `failed` or `returned`. */
  usedToday(userId: string, since: Date): Promise<Usd>;
  insertQuote(q: PayoutQuoteRecord): Promise<void>;
  /** The user's own quote, with when it was used (null while unused). Null if unknown or another user's. */
  getQuote(userId: string, quoteId: string): Promise<(PayoutQuoteRecord & { usedAt: Date | null }) | null>;
  /** Sets `used_at` if the quote is unused. False if it was already used. */
  markQuoteUsed(quoteId: string, now: Date): Promise<boolean>;
  /**
   * Inserts the payout in state `reserved` at version 0 (`updated_at = createdAt`) and its first
   * `payout_events` row. False if the serial is taken (the caller draws another).
   */
  insert(p: NewPayout): Promise<boolean>;
  get(id: string): Promise<PayoutRecord | null>;
  getForUser(userId: string, id: string): Promise<PayoutRecord | null>;
  /** `serial` must already be normalised (upper case). */
  getBySerial(userId: string, serial: string): Promise<PayoutRecord | null>;
  /** The user's payout made from this quote, if any. */
  findByQuote(userId: string, quoteId: string): Promise<PayoutRecord | null>;
  /**
   * Optimistic update: applies `patch` only if the payout is still at `fromVersion`, bumps the version,
   * sets `updated_at = event.at` and appends a `payout_events` row (from the old state to the new one,
   * or to the same state when the patch does not move it). False on a version conflict: nothing changes.
   */
  advance(id: string, fromVersion: number, patch: PayoutPatch, event: { at: Date; data: Record<string, unknown> }): Promise<boolean>;
  /** Payouts in any of `states`, least recently updated first; with `after`, only those after that position. */
  listActive(states: readonly PayoutState[], limit: number, after?: PayoutCursor): Promise<PayoutRecord[]>;
  /**
   * Payouts nobody has been told are slow: still on their way (not terminal, not `returning`), no
   * `slow_notified_at`, created at or before `createdBefore`. Oldest first.
   */
  listSlow(createdBefore: Date, limit: number): Promise<PayoutRecord[]>;
  /** Sets `slow_notified_at` if it is still empty (no version bump, no event). False if it was already set. */
  markSlowNotified(id: string, at: Date): Promise<boolean>;
  /**
   * Payouts in `state` that entered it before `enteredBefore` and have not been flagged for review
   * in it yet (`markReviewFlagged`). Oldest first.
   */
  listStuck(state: PayoutState, enteredBefore: Date, limit: number): Promise<PayoutRecord[]>;
  /**
   * D9: payouts held by a frozen owner, `reserved` or `initiated`, that entered that state before `enteredBefore`
   * and have not been flagged for review in it yet (`markReviewFlagged`). Oldest first.
   */
  listFrozenHeld(enteredBefore: Date, limit: number): Promise<PayoutRecord[]>;
  /**
   * Records, once, that a person was asked to look at the payout while it sits in `state`: a
   * `payout_events` row `{t: "review_flagged"}` from and to `state`. The payout row is not changed.
   * False if the payout is no longer in `state` or was already flagged in it.
   */
  markReviewFlagged(id: string, state: PayoutState, at: Date): Promise<boolean>;
  /**
   * `failed` payouts whose `failure_reason` is one of `reasons.exact` or starts with one of
   * `reasons.prefixes` (literally: no wildcards), that failed at or after `since` (by `updated_at`). Oldest first.
   */
  listFailedSince(reasons: FailureReasons, since: Date, limit: number, after?: PayoutCursor): Promise<PayoutRecord[]>;
  /** Moves the late watch's scan start forward to `block` (never backwards). No version bump, no event. */
  setLateScanFrom(id: string, block: bigint): Promise<void>;
  /** The user's oldest payout in `returning`, or null. */
  oldestReturning(userId: string): Promise<PayoutRecord | null>;
  /** Same ordering and cursor rules as `DepositRepo.listReceipts`. */
  listForActivity(userId: string, opts: { after?: ActivityCursor; limit: number }): Promise<PayoutActivityItem[]>;
}

/** An outgoing transfer's quote as stored: the figures the person was shown and the config versions they were decided under. */
export type TransferQuoteRecord = {
  id: string;
  userId: string;
  kind: TransferKind;
  /** Set exactly for a send. */
  recipientUserId: string | null;
  /** Set exactly for a withdrawal. */
  withdrawAddressId: string | null;
  toAddress: string;
  amountUsd: Usd;
  /** The network cost reserved on top of the amount. */
  bufferUsd: Usd;
  /** The provider's fee estimate the buffer was derived from. */
  estimateUsd: Usd;
  linkId: string | null;
  note: string | null;
  riskVersion: number;
  limitsVersion: number;
  flagsVersion: number;
  expiresAt: Date;
  createdAt: Date;
};

export type TransferKind = "send" | "withdraw";

/** What confirming a quote writes. Never changes afterwards. */
export type NewTransfer = {
  id: string;
  userId: string;
  serial: string;
  quoteId: string;
  kind: TransferKind;
  recipientUserId: string | null;
  withdrawAddressId: string | null;
  toAddress: string;
  amountUsd: Usd;
  bufferUsd: Usd;
  linkId: string | null;
  note: string | null;
  createdAt: Date;
};

/** What moves as a transfer progresses (the columns the app role may update). */
export type TransferPatch = Partial<{
  state: TransferState;
  fromBlock: bigint | null;
  txHash: string | null;
  providerRef: string | null;
  reportedFeeUsd: Usd | null;
  actualFeeUsd: Usd | null;
  failureReason: string | null;
  reviewFlaggedAt: Date | null;
  sendingAt: Date | null;
  sentAt: Date | null;
  completedAt: Date | null;
  unseenAt: Date | null;
}>;

export type TransferRecord = NewTransfer & {
  state: TransferState;
  stateVersion: number;
  fromBlock: bigint | null;
  txHash: string | null;
  providerRef: string | null;
  reportedFeeUsd: Usd | null;
  actualFeeUsd: Usd | null;
  failureReason: string | null;
  reviewFlaggedAt: Date | null;
  sendingAt: Date | null;
  sentAt: Date | null;
  completedAt: Date | null;
  /** The last block the D5 evidence scan fully read; null before the first scan. */
  scanCursorBlock: bigint | null;
  /** When it entered send_unseen; its late-evidence watch runs 7 days from here. */
  unseenAt: Date | null;
  updatedAt: Date;
};

/** One of the user's own transfers as the activity feed reads it. `toAddress` is for the last four characters only: never shown whole. */
export type TransferActivityItem = {
  serial: string;
  kind: TransferKind;
  state: TransferState;
  amountUsd: Usd;
  bufferUsd: Usd;
  actualFeeUsd: Usd | null;
  toAddress: string;
  /** A send's recipient; null for a withdrawal. */
  recipientDisplayName: string | null;
  createdAt: Date;
};

/** A position in a transfer sweep: the last row's `updatedAt` and `id`. */
export type TransferCursor = { updatedAt: Date; id: string };

/** Writes that can lose a uniqueness race report it as `false` (the transaction stays usable) instead of throwing. */
export interface TransferRepo {
  insertQuote(q: TransferQuoteRecord): Promise<void>;
  /** The user's own quote, with when it was used (null while unused). Null if unknown or another user's. */
  getQuote(userId: string, quoteId: string): Promise<(TransferQuoteRecord & { usedAt: Date | null }) | null>;
  /** Sets `used_at` if the quote is unused. False if it was already used. */
  markQuoteUsed(quoteId: string, now: Date): Promise<boolean>;
  /**
   * Inserts the transfer in state `reserved` at version 0 (`updated_at = createdAt`) and its first
   * `transfer_events` row. False if the serial is taken (the caller draws another). A second transfer
   * for the same quote still throws.
   */
  insert(t: NewTransfer): Promise<boolean>;
  get(id: string): Promise<TransferRecord | null>;
  /** The user's own transfer made from `quoteId`, or null (unknown, unused, or another user's). */
  findByQuote(userId: string, quoteId: string): Promise<TransferRecord | null>;
  /** The user's own transfer, by id or by serial (`idOrSerial`: a serial must already be upper case). */
  getForUser(userId: string, idOrSerial: string): Promise<TransferRecord | null>;
  /**
   * Optimistic update: applies `patch` only if the transfer is still at `fromVersion`, bumps the version,
   * sets `updated_at = event.at` and appends a `transfer_events` row (from the old state to the new one,
   * or to the same state when the patch does not move it). False on a version conflict: nothing changes,
   * no event is written. A tx hash already on another transfer throws (unique violation).
   */
  advance(id: string, fromVersion: number, patch: TransferPatch, event: { at: Date; data: Record<string, unknown> }): Promise<boolean>;
  /**
   * Transfers in any of `states`, least recently updated first; with `after`, only those strictly after that
   * (updated_at, id), so a sweep pages through rows that never change instead of re-reading the first page.
   */
  listActive(states: readonly TransferState[], limit: number, after?: TransferCursor): Promise<TransferRecord[]>;
  /** The id of the transfer whose `tx_hash` is `txHash` (normalised), in any state, or null. */
  holderOfHash(txHash: string): Promise<string | null>;
  /** Moves the evidence scan's cursor forward to `block` (never backwards). No version bump, no event. */
  setScanCursor(id: string, block: bigint): Promise<void>;
  /**
   * Whether a send to `recipientUserId` of exactly `amount` is still on its way (`sending`, `send_unknown`,
   * `send_unseen` or `sent`): it could still explain a Settle-origin deposit that no send has linked yet.
   */
  sendCouldExplain(recipientUserId: string, amount: Usd): Promise<boolean>;
  /** Total of the user's transfers created at or after `since` that are not `failed`. */
  usedToday(userId: string, since: Date): Promise<Usd>;
  /**
   * The `sent` or `completed` transfer whose transaction is `txHash` (normalised) on `chain`, or null.
   * Transfers are Base only for now: any other chain answers null.
   */
  sentWithHash(chain: Chain, txHash: string): Promise<TransferRecord | null>;
  /** Distinct Settle users the user last sent to (failed sends excluded), most recent send first. */
  recentRecipients(userId: string, limit: number): Promise<{ userId: string; lastSentAt: Date }[]>;
  /** Whether a transfer that is not `failed` is already paying the link: a request is paid by one send at a time. */
  linkInFlight(linkId: string): Promise<boolean>;
  /** The user's own transfers, any state. Same ordering and cursor rules as `DepositRepo.listReceipts`. */
  listForActivity(userId: string, opts: { after?: ActivityCursor; limit: number }): Promise<TransferActivityItem[]>;
}

export type WithdrawAddressState = "pending" | "active" | "removed";

/** A saved withdrawal destination. `address` is lowercased; only its owner ever sees it whole. */
export type WithdrawAddressRecord = {
  id: string;
  userId: string;
  chain: "base";
  address: string;
  label: string | null;
  state: WithdrawAddressState;
  /** Set when it becomes active: added + the cooling-off period. Nothing can be sent to it before then. */
  usableFrom: Date | null;
  /** When it was screened clear when added. Confirm re-screens every withdrawal but does not write this. */
  screenedAt: Date;
  createdAt: Date;
  activatedAt: Date | null;
  removedAt: Date | null;
};

/** Writes that can lose a uniqueness race report it as `false` (the transaction stays usable) instead of throwing. */
export interface WithdrawAddressRepo {
  /** Inserts a `pending` row. False if the user already has a live (not removed) row for this address. */
  insertPending(a: { id: string; userId: string; chain: "base"; address: string; label: string | null; screenedAt: Date; createdAt: Date }): Promise<boolean>;
  /** The user's own row, in any state. Null if unknown or another user's. */
  get(userId: string, id: string): Promise<WithdrawAddressRecord | null>;
  /**
   * The same as `get`, but holds the row (`FOR SHARE`) for the rest of the transaction: a concurrent remove
   * waits for it, and a remove that committed first is seen.
   */
  getForUse(userId: string, id: string): Promise<WithdrawAddressRecord | null>;
  /** The user's live (pending or active) row for `address` (lowercased), or null. */
  findLive(userId: string, chain: "base", address: string): Promise<WithdrawAddressRecord | null>;
  /** `pending → active` with `usable_from`. False unless the row is the user's and still pending. */
  activate(userId: string, id: string, at: Date, usableFrom: Date): Promise<boolean>;
  /** `pending | active → removed`. False if unknown, another user's or already removed. */
  remove(userId: string, id: string, at: Date): Promise<boolean>;
  /** The user's active addresses, oldest first. */
  listActive(userId: string): Promise<WithdrawAddressRecord[]>;
  /** Whether any Settle wallet holds `address`, on any chain, compared case-insensitively. */
  isSettleAddress(address: string): Promise<boolean>;
}

/** The stored sanctions list's state row. Every time in it is the database's (R7). */
export type SanctionsListState = {
  version: SanctionsListVersion;
  addressCount: number;
  /** Stored addresses in the `evm` family (`0x` plus 40 lowercase hex digits). */
  evmCount: number;
  loadedAt: Date;
  /** When the stored list was last confirmed against the source. */
  checkedAt: Date;
  /** `now() - checked_at` on the database clock, in milliseconds. */
  ageMs: number;
  /** `now() - loaded_at` on the database clock, in milliseconds. */
  loadedAgeMs: number;
};

/**
 * Our copy of the sanctions list. Every time is the database's (R7): no method takes a `Date`, and freshness is
 * computed in SQL.
 */
export interface SanctionsRepo {
  /** The state row, with its age measured in the same query; null while no list was ever loaded. */
  state(): Promise<SanctionsListState | null>;
  /** Whether `address` is listed: an exact match on the stored (normalised) form. */
  isListed(address: string): Promise<boolean>;
  /**
   * Takes the refresh's transaction-level advisory lock (`SANCTIONS_REFRESH_LOCK_ID`), released when the transaction
   * ends. It waits at most `waitMs` (`SET LOCAL lock_timeout`): false when another holder kept it that long, with the
   * caller's transaction still usable and nothing written.
   */
  lockForRefresh(waitMs: number): Promise<boolean>;
  /**
   * Replaces every row with `rows` and upserts the state row (`loaded_at = checked_at = now()`), inside the caller's
   * transaction: a failure leaves the old list whole.
   */
  replaceList(rows: Array<{ address: string; symbols: string[]; sdnUids: number[] }>, version: SanctionsListVersion, counts: { address: number; evm: number }): Promise<void>;
  /** `checked_at = greatest(now(), loaded_at)`: the stored list was confirmed against the source just now. */
  markChecked(): Promise<void>;
}

export type IdKind = "bvn" | "nin";
export type CheckKind = IdKind | "document";
export type CheckPurpose = "tier2" | "tier3" | "recovery";
/**
 * `pending`: waiting on the provider (documents). `matched`/`mismatch`/`not_found`: an ID lookup's answer.
 * `screen_review`: an ID that matched but whose person screen needs a person (the number is kept for ops).
 * `review`: a document a person must decide. `approved`/`rejected`: final. Only `pending`, `screen_review`
 * and `review` ever move.
 */
export type CheckStatus = "pending" | "matched" | "mismatch" | "not_found" | "screen_review" | "approved" | "rejected" | "review";

/** One identity check. `number` is opened (plaintext) for an ID check and null for a document. */
export type IdentityCheck = {
  id: string;
  /** Null only for a recovery check whose attempt resolved no user. */
  userId: string | null;
  purpose: CheckPurpose;
  kind: CheckKind;
  number: string | null;
  providerRef: string | null;
  status: CheckStatus;
  createdAt: Date;
  decidedAt: Date | null;
  /**
   * On a Tier 2 BVN row only: the NIN row of the same try (the anchor), set at insert. A paired row never counts
   * as a try (D6). Null on every other row.
   */
  pairCheckId: string | null;
  /** On a paired BVN row whose `confirmId` answered: `confirmVerdict`'s answer. Null otherwise (refused, unpaired). */
  confirmVerdict: "match" | "partial" | "no_match" | null;
};

/** A declared Tier 3 address (D7). Stored sealed as one JSON value. */
export type DeclaredAddress = { line1: string; line2?: string; city: string; state: string; country: "NG" };

/** What is stored about the user's identity, opened. Null fields were never set. */
export type KycRecord = { bvn: string | null; nin: string | null; address: DeclaredAddress | null; updatedAt: Date };

export type CaseKind = "person_screen" | "document_review" | "id_review" | "receive_over_threshold" | "not_me";
export type ComplianceCase = {
  id: string;
  userId: string;
  kind: CaseKind;
  /** An identity check id, a contact change id, or a Lagos day as `YYYY-MM-DD`. */
  subjectId: string;
  status: "open" | "closed";
  openedAt: Date;
  closedAt: Date | null;
  closedBy: string | null;
  note: string | null;
};

/** A document check the poll should ask the provider about. */
export type PendingDocument = { id: string; userId: string | null; purpose: CheckPurpose; providerRef: string | null; createdAt: Date };
/** Where the document poll left off: the last check it read. */
export type DocumentCursor = { createdAt: Date; id: string };

/** The audit log's categories (D17): users, reconciliation, fees, flags, the team, compliance cases, personal data. */
export type AuditCategory = "USR" | "REC" | "FEE" | "FLG" | "TEAM" | "CASE" | "PII";

/**
 * One `ops_audit` row (D17). The ops CLI passes the first five fields only (its unfreeze, confirm-contacts and
 * recovery-release rows, written through the application, also carry their action's `category`); an admin write adds
 * who (`adminId`), the request (`requestId`), how they signed in (`auth`), its `category`, and what it changed
 * (`target`, `before`, `after`). Never personal data: names things by id. The app role reads back only the CLI's
 * columns (`audited`, `lastAuditAt`); the rest is the admin role's to read.
 */
export type AuditRow = {
  at: Date;
  actor: string;
  action: string;
  subjectId: string;
  note: string | null;
  adminId?: string;
  category?: AuditCategory;
  target?: string;
  before?: string;
  after?: string;
  requestId?: string;
  auth?: string;
};

/**
 * Identity checks, one ID per account, compliance cases, the ops audit and the once-a-day notices. Numbers,
 * addresses and contacts go in and come out in plaintext: persistence seals them (ADR 0009).
 * Writes that can lose a uniqueness race report it as `false` (the transaction stays usable) instead of throwing.
 */
export interface ComplianceRepo {
  /**
   * The stored numbers and address, **opened**. For ops only (`kyc:decide`); never on a user-facing or recovery
   * path. Compare with `idNumberMatches`, report status with `kycStatus`. Null if nothing is stored yet.
   */
  getKyc(userId: string): Promise<KycRecord | null>;
  /** Whether a number and an address are stored, without opening anything. All false if nothing is stored. */
  kycStatus(userId: string): Promise<{ hasBvn: boolean; hasNin: boolean; hasAddress: boolean }>;
  /** Compares `number` with the user's stored number of `kind` by blind index (D11), opening nothing. `none` if none is stored. */
  idNumberMatches(userId: string, kind: IdKind, number: string): Promise<"match" | "differs" | "none">;
  /**
   * Stores the user's verified number of `kind`, sealed with a blind index. `stored` also when that same number
   * is already stored; `already_set` (nothing written) when a different number is (set once).
   */
  setIdNumber(userId: string, kind: IdKind, number: string, now: Date): Promise<"stored" | "already_set">;
  setAddress(userId: string, address: DeclaredAddress, now: Date): Promise<void>;
  /**
   * One ID, one account (D5): `taken` if the number is verified for another user. A user has at most one
   * number of each kind: `already_set` if the user already holds a different one. Nothing is written unless `claimed`.
   */
  claimVerifiedId(kind: IdKind, number: string, userId: string, now: Date): Promise<"claimed" | "already_mine" | "taken" | "already_set">;
  /**
   * `number` must be set for an ID check and null for a document. `decidedAt` must be null exactly when `status`
   * is `pending`, `screen_review` or `review` (a database check). A duplicate id or provider ref throws.
   */
  insertCheck(c: IdentityCheck): Promise<void>;
  /**
   * Moves a `pending`, `screen_review` or `review` check to `status`; `decided_at = at` when `status` is final
   * (set once), null otherwise. False if it is unknown or already final.
   */
  decideCheck(id: string, status: CheckStatus, at: Date): Promise<boolean>;
  /**
   * Document checks still `pending`, oldest first (`created_at`, then id). With `after`, only those strictly after
   * it, so a page of checks that never resolve cannot hide the ones behind it.
   */
  pendingDocuments(limit: number, after?: DocumentCursor): Promise<PendingDocument[]>;
  /**
   * BVN checks created at or after `since` that have a final status (any but `pending`): `answered` counts them all,
   * `notFound` those with status `not_found`. Counts only; nothing is opened.
   */
  bvnOutcomesSince(since: Date): Promise<{ answered: number; notFound: number }>;
  /** The check with its number opened. Null if unknown. */
  checkById(id: string): Promise<IdentityCheck | null>;
  /** The paired BVN row whose `pairCheckId` is `checkId` (a NIN row of a Tier 2 try), its number opened; else null. */
  pairOf(checkId: string): Promise<IdentityCheck | null>;
  /**
   * The user's unpaired checks of one purpose and the given kinds created at or after `since` (any status): the D6
   * caps. A paired BVN row is part of its NIN row's try, so it is never counted (tries, not calls). Recovery rows
   * never count toward a Tier 2 or Tier 3 cap: anyone who knows a bank account can make them.
   */
  countChecksSince(userId: string, purpose: CheckPurpose, kinds: CheckKind[], since: Date): Promise<number>;
  /** Whether the user has a Tier 3 document check that was approved (R3). */
  hasApprovedTier3Document(userId: string): Promise<boolean>;
  /** The user's newest `pending` tier check (purpose `tier2` or `tier3`; never a recovery check), or null. */
  pendingCheckOf(userId: string): Promise<{ checkId: string; since: Date } | null>;
  /** The user's newest tier check whatever its status, a pair's anchor only (never a recovery check), or null. */
  latestTierCheck(userId: string): Promise<{ checkId: string; purpose: "tier2" | "tier3"; kind: CheckKind; status: CheckStatus; providerRef: string | null } | null>;
  /**
   * Opens a case. False if one of the same user, kind and subject is already open. A case that opens raises
   * the alert `compliance.case_opened` (ids only) once its transaction commits.
   */
  openCase(c: { id: string; userId: string; kind: CaseKind; subjectId: string; openedAt: Date; note?: string | null }): Promise<boolean>;
  /** Oldest first; every case when `status` is omitted. */
  listCases(status?: "open" | "closed"): Promise<ComplianceCase[]>;
  /** The user's open cases, oldest first. */
  openCasesOf(userId: string): Promise<Array<{ id: string; kind: CaseKind; subjectId: string }>>;
  /** Whether a case of this user, kind and subject was ever opened (open or closed): a case opened "once". */
  caseExists(userId: string, kind: CaseKind, subjectId: string): Promise<boolean>;
  /** False if the case is unknown or already closed. */
  closeCase(id: string, by: string, note: string | null, at: Date): Promise<boolean>;
  /** Appends one row to the append-only `ops_audit`. An `unfreeze` row needs the owner or the admin role (D12). */
  audit(row: AuditRow): Promise<void>;
  /**
   * Whether `ops_audit` already holds `action`, or `action` with an outcome (`{action}:{outcome}`), on `subjectId`:
   * an ops command re-run after a crash audits once, whatever its outcome was.
   */
  audited(action: string, subjectId: string): Promise<boolean>;
  /**
   * When `ops_audit` last recorded exactly `action` on `subjectId` (`action = $1`, never `audited`'s prefix match, so
   * an `unfreeze:read-contacts` row never counts as an `unfreeze`), or null if never.
   */
  lastAuditAt(action: string, subjectId: string): Promise<Date | null>;
  /** `day` is a Lagos day, `YYYY-MM-DD`. False if the notice was already marked for that user and day. */
  markLimitNotice(userId: string, day: string, kind: "reached"): Promise<boolean>;
  /** `day` is a Lagos day, `YYYY-MM-DD`. False if already marked. */
  markReceiveNotice(userId: string, day: string): Promise<boolean>;
  /**
   * Total of credited deposits to the user created at or after `since`, excluding Settle-origin transfer credits
   * (`from_settle` or linked to a send) and cash-out refunds (linked to a payout). A refund that lands before it
   * is linked to its payout still counts until it is linked. With `before`, only deposits created before it count.
   */
  receivedSince(userId: string, since: Date, before?: Date): Promise<Usd>;
}

/** A recovery attempt's step: `bank` (internal, never returned to the client) and then a `RecoveryStep`. */
export type RecoveryAttemptStep = "bank" | RecoveryStep;

/** One recovery attempt. The resolved `userId` is never returned to the client. `newContact` is opened. */
export type RecoveryAttempt = {
  id: string;
  userId: string | null;
  bankAccountId: string | null;
  /**
   * The step-1 bank account as `{bankCode}:{blind index of the number}`, set once when the attempt leaves `bank`
   * (null before). Every recovery limit is keyed on it, for null and resolved attempts alike.
   */
  bankKey: string | null;
  step: RecoveryAttemptStep;
  identityTries: number;
  /** When the identity step passed (set once); null until then, and on the document route. */
  identityPassedAt: Date | null;
  documentCheckId: string | null;
  newContact: ContactRef | null;
  codeHmac: string | null;
  codeExpiresAt: Date | null;
  codeAttempts: number;
  expiresAt: Date;
  createdAt: Date;
  /**
   * When ops released it (`ops recovery:release`, or `ops unfreeze --release-recovery <id>`), else null: the hold
   * after "It wasn't me" no longer applies to it. Only the owner sets it.
   */
  releasedAt: Date | null;
};

/** What may move on an attempt (the columns the app role may update). `newContact` is sealed by persistence. */
export type RecoveryAttemptPatch = Partial<{
  userId: string | null;
  bankAccountId: string | null;
  /** The step-1 bank account in plaintext: persistence stores only its key (`bankKey`). Set once. */
  bank: { bankCode: string; accountNumber: string };
  step: RecoveryAttemptStep;
  identityTries: number;
  /** Set once: a database trigger refuses changing or clearing it. */
  identityPassedAt: Date;
  /** One attempt per check (unique). */
  documentCheckId: string | null;
  newContact: ContactRef | null;
  codeHmac: string | null;
  codeExpiresAt: Date | null;
  codeAttempts: number;
}>;

/** What a completed recovery changed. Contacts in plaintext: persistence seals them. */
export type NewContactChange = {
  id: string;
  userId: string;
  attemptId: string;
  /** The user's contacts before the change. */
  oldContacts: ContactRef[];
  newContact: ContactRef;
  notMeTokenSha256: string;
  notMeExpiresAt: Date;
  holdUntil: Date;
  createdAt: Date;
};

/** An attempt as ops may list it: `route` is `document` when it submitted a document, else `identity`. */
export type RecoveryAttemptSummary = { id: string; step: RecoveryAttemptStep; createdAt: Date; route: "identity" | "document" };

/** A stored change. `notMeTokenSha256` lets the sender check the token it derives before it sends the link. */
export type ContactChange = NewContactChange & { undoneAt: Date | null };

/** Writes that can lose a uniqueness race report it as `false` (the transaction stays usable) instead of throwing. */
export interface RecoveryRepo {
  /** Starts an attempt at step `bank`, with no user. */
  insertAttempt(a: { id: string; tokenSha256: string; expiresAt: Date; createdAt: Date }): Promise<void>;
  /** Null if unknown, expired at `now` (`expires_at <= now`) or `dead`. */
  attemptByToken(tokenSha256: string, now: Date): Promise<RecoveryAttempt | null>;
  /**
   * The same as `attemptByToken`, but holds the row (`FOR UPDATE`) for the rest of the transaction, so
   * concurrent tries on one attempt run one at a time and none is lost.
   */
  attemptByTokenForUpdate(tokenSha256: string, now: Date): Promise<RecoveryAttempt | null>;
  /** Any attempt by id, expired or not (the worker completes after the cookie's time). */
  attemptById(id: string): Promise<RecoveryAttempt | null>;
  /**
   * The attempt that submitted this document check, expired or not; null if none (also once it was purged: the
   * poll and `kyc:decide` must then reject a recovery check). The purge keeps an `awaiting_review` attempt whose
   * check is still undecided.
   */
  attemptByDocumentCheck(checkId: string): Promise<RecoveryAttempt | null>;
  /**
   * Ids of attempts at `awaiting_review` that may complete now: identity passed, or their document check is
   * `approved`. Oldest first, at most `limit`, expired or not, with a frozen user's attempts (held for ops) after
   * all the others. No lock: the worker's retry sweep for completions that failed after the check was decided.
   * Left out, so they never fill a pass: an attempt held for a time at `at.now` (another attempt's live change still
   * in its hold, or a press of "It wasn't me" within `at.notMeTtlSeconds` on an attempt not released), unless it
   * started more than `at.maxAgeMs` ago (the sweep ends it); and one whose `sweepAfter` (`deferSweep`) is later.
   */
  awaitingCompletion(limit: number, at: { now: Date; notMeTtlSeconds: number; maxAgeMs: number }): Promise<string[]>;
  /** The sweep leaves the attempt out until `until` (after its completion threw). Unknown ids change nothing. */
  deferSweep(id: string, until: Date): Promise<void>;
  /** The user's attempts at one of `steps`, oldest first: ids, step, start and route only (nothing sealed is opened). */
  attemptSummariesOf(userId: string, steps: readonly RecoveryAttemptStep[]): Promise<RecoveryAttemptSummary[]>;
  /** Moves the user's attempts at one of `steps` to `dead` (they are never completed). Returns how many. */
  endAttemptsOf(userId: string, steps: readonly RecoveryAttemptStep[]): Promise<number>;
  /**
   * Marks one attempt released at `at`, only while it is at `awaiting_review` and not released yet (`ops
   * recovery:release`, `ops unfreeze --release-recovery`). False otherwise, or for an unknown id. Owner connection
   * only (ops): the app role has no grant on the column, so it throws there.
   */
  releaseAttempt(id: string, at: Date): Promise<boolean>;
  /** Whether the user has a released attempt still at `awaiting_review` that started at `startedAfter` or later. */
  releasedWaiting(userId: string, startedAfter: Date): Promise<boolean>;
  /** Applies `patch` only if the attempt is at `fromStep` (or one of them). False otherwise: nothing changes. */
  advanceAttempt(id: string, fromStep: RecoveryAttemptStep | readonly RecoveryAttemptStep[], patch: RecoveryAttemptPatch): Promise<boolean>;
  /** Every user with an account of `bankCode` and `accountNumber` (looked up by blind index), verified or not. */
  bankAccountOwners(bankCode: string, accountNumber: string): Promise<Array<{ userId: string; bankAccountId: string; accountName: string; verified: boolean }>>;
  /** False if the attempt already has a change (completing is idempotent per attempt). */
  insertContactChange(c: NewContactChange): Promise<boolean>;
  /** By the not-me token's hash, whatever its expiry or undone state (the caller tells them apart). */
  contactChangeByToken(notMeTokenSha256: string): Promise<ContactChange | null>;
  contactChangeById(id: string): Promise<ContactChange | null>;
  /**
   * The user's newest change, or null; with `live`, the newest that is not undone. Newest by id (a uuidv7 made
   * under the user-row lock), not by `createdAt`.
   */
  latestContactChange(userId: string, opts?: { live?: boolean }): Promise<ContactChange | null>;
  /**
   * Every change of the user, live or undone, oldest first by id, opened (snapshot and new contact): `ops unfreeze`
   * builds its chain check from them (`notMeChain`).
   */
  contactChangesOf(userId: string): Promise<ContactChange[]>;
  /** Sets `undone_at` once. False if unknown or already undone. */
  markUndone(id: string, at: Date): Promise<boolean>;
  /** When the user's most recently undone change was undone ("It wasn't me"), or null if none ever was. */
  lastUndoneAt(userId: string): Promise<Date | null>;
}

// ---- reconciliation (Phase 6) -------------------------------------------------------------------------
// The kinds mirror `ReconKind` and `ReconSeverity` in @settle/domain (ports may import only contracts).

/** How long recon observations are kept (the retention loop purges older ones; `previousReading` reads no older run). */
export const RECON_OBSERVATION_RETENTION_MS = 30 * 86_400_000;

/** A run's writes after it stopped running (marked abandoned, or finished): refused, nothing written. */
export class ReconRunNotRunningError extends Error {
  constructor(readonly runId: string) {
    super(`recon run ${runId} is not running`);
    this.name = "ReconRunNotRunningError";
  }
}

export type ReconCaseKind =
  | "wallet_shortfall"
  | "wallet_surplus"
  | "fee_wallet"
  | "negative_balance"
  | "reserve_mismatch"
  | "payout_mismatch"
  | "stuck_payout"
  | "stuck_transfer"
  | "unsupported_asset";
export type ReconCaseSeverity = "critical" | "warn" | "info";
export type ReconRunStatus = "requested" | "running" | "completed" | "partial" | "failed";
export type ReconRunTrigger = "scheduled" | "manual";
/** `unchecked`: the run could not read the subject (D4). It is never compared as zero. */
export type ReconDirection = "shortfall" | "surplus" | "none" | "unchecked";
export type ReconCaseStatus = "open" | "escalated" | "resolved";
export type ReconCaseEventKind =
  | "opened"
  | "seen"
  | "cleared"
  | "escalated"
  | "resolved"
  | "adjustment_proposed"
  | "adjustment_posted"
  | "adjustment_rejected"
  | "adjustment_cancelled";

export type ReconRun = {
  id: string;
  /** Set when the run starts (`REC-MMDD-HHmm`). */
  label: string | null;
  trigger: ReconRunTrigger;
  requestedBy: string | null;
  requestedAt: Date | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  status: ReconRunStatus;
  blockNumber: bigint | null;
  walletsChecked: number;
  walletsUnchecked: number;
  found: number;
  opened: number;
  errorCode: string | null;
  /** Sums of the holder balances and the on-chain balances of the wallets this run checked. */
  ledgerTotal: Usd | null;
  chainTotal: Usd | null;
};

export type ReconRunResult = {
  status: "completed" | "partial" | "failed";
  finishedAt: Date;
  blockNumber: bigint | null;
  walletsChecked: number;
  walletsUnchecked: number;
  found: number;
  opened: number;
  errorCode: string | null;
  ledgerTotal: Usd | null;
  chainTotal: Usd | null;
};

/**
 * One subject's reading in one run. Amounts are micro-USD, except for `unsupported_asset` (raw token units).
 * `amount` is the unexplained part (0 for `none` and `unchecked`).
 */
export type ReconObservation = {
  runId: string;
  kind: ReconCaseKind;
  subjectKey: string;
  direction: ReconDirection;
  amount: bigint;
  ledger: bigint | null;
  chain: bigint | null;
  inFlight: bigint | null;
  at: Date;
};

export type ReconCase = {
  id: string;
  /** `D-1001` onwards. */
  serial: string;
  kind: ReconCaseKind;
  subjectKey: string;
  userId: string | null;
  severity: ReconCaseSeverity;
  status: ReconCaseStatus;
  amount: bigint;
  ledger: bigint | null;
  chain: bigint | null;
  openedRunId: string;
  lastRunId: string;
  openedAt: Date;
  /** "Cleared on its own": a later run found the variance gone. The case stays open (D7). */
  clearedAt: Date | null;
  escalatedBy: string | null;
  escalatedAt: Date | null;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  resolutionNote: string | null;
  adjustmentId: string | null;
};

export type ReconCaseEvent = {
  id: string;
  caseId: string;
  at: Date;
  /** `recon` for the worker, else the admin's id. */
  actor: string;
  event: ReconCaseEventKind;
  detail: Record<string, unknown>;
};

/** A finding to open a case for, or to update the subject's unresolved case with. */
export type ReconCaseInput = {
  kind: ReconCaseKind;
  subjectKey: string;
  userId: string | null;
  severity: ReconCaseSeverity;
  amount: bigint;
  ledger: bigint | null;
  chain: bigint | null;
  runId: string;
  at: Date;
  /** Added to the `opened` or `seen` event's detail (evidence such as the provider's balance). */
  detail?: Record<string, unknown>;
};

/**
 * Reconciliation runs, observations and discrepancy cases (D3 to D7). The worker connects as `settle_app`, which may
 * insert runs, observations, cases and events and update only a run's progress and a case's run fields:
 * `escalate` and `resolve` need the admin role (Task 11) and throw for the app role.
 */
export interface ReconRepo {
  /** Records a `requested` manual run. False (nothing written) when a run is already requested or the id exists. */
  requestRun(r: { id: string; requestedBy: string; at: Date }): Promise<boolean>;
  /**
   * Holds the "Run now" lock (a transaction-scoped advisory lock) for the rest of the transaction: two requests
   * check for a run, or one queued, one after the other.
   */
  lockRunRequests(): Promise<void>;
  /** The payloads of the outbox's `topic` messages not yet handled (`pending`, due or not): queued "Run now" requests, oldest first. */
  queuedRunRequests(topic: string): Promise<unknown[]>;
  /** The running run, else the requested one, else null. */
  activeRun(): Promise<{ id: string; status: "requested" | "running" } | null>;
  nextRequested(): Promise<{ id: string; requestedBy: string } | null>;
  /**
   * One step, in the caller's transaction: every `running` run started before `staleBefore` is marked `failed`
   * (`abandoned`, finished at `startedAt`); then the `requested` run with this id becomes `running`, or a `running`
   * row is inserted. False (only the first step applied) when another run is still running or the id is taken.
   */
  startRun(r: { id: string; label: string; trigger: ReconRunTrigger; requestedBy: string | null; startedAt: Date; staleBefore: Date }): Promise<boolean>;
  /** Only a `running` run finishes (false otherwise, e.g. once it was marked abandoned). A finished run is final. */
  finishRun(id: string, r: ReconRunResult): Promise<boolean>;
  /** Newest first (by start, or request for a run not started yet). */
  recentRuns(limit: number): Promise<ReconRun[]>;
  /** The last `n` finished runs (completed, partial or failed), newest first. */
  lastFinished(n: number): Promise<Array<{ id: string; status: "completed" | "partial" | "failed"; finishedAt: Date; errorCode: string | null }>>;
  /** The Overview's "Money held": from the latest `completed` or `partial` run. */
  lastHeld(): Promise<{ ledgerTotal: Usd | null; chainTotal: Usd | null; walletsUnchecked: number; finishedAt: Date; label: string | null } | null>;
  /**
   * The subject's reading in the most recent `completed` or `partial` run started before `beforeStartedAt` that read
   * it: a run with an `unchecked` observation of `subjectKey` (of any kind) is skipped. Its observation of `kind`
   * gives the direction, or `none` when it stored none (read and explained). Null when no earlier run read it (D4).
   * Runs started more than `RECON_OBSERVATION_RETENTION_MS` before `beforeStartedAt` are not read: their observations
   * may have been purged, so their silence proves nothing.
   */
  previousReading(kind: ReconCaseKind, subjectKey: string, beforeStartedAt: Date): Promise<{ direction: "shortfall" | "surplus" | "none" } | null>;
  /** Every wallet address on `chain` with the wallet account that owns it. */
  reconWallets(chain: Chain): Promise<Array<{ userId: string; provider: string; providerAccountId: string; address: string }>>;
  /** Every holder account's balance, by account key. */
  holderBalances(): Promise<Map<string, Usd>>;
  /** `settle:fee_wallet`'s balance: 0 while the account does not exist (no fee booked yet). */
  feeWalletBalance(): Promise<Usd>;
  /**
   * D3, by holder key: what may have left each wallet with its holder not yet credited, each item counted once against
   * the holder its money leaves from (the account of the user's Base address, as the payout and send entries post).
   * Payouts with no complete, sent or late_sent entry, amount plus `feeAllowance`: in `funding`, `funding_unknown`,
   * `funded`, `processing` or `returning`; in `needs_review` only when money may have left (funded at some point,
   * funding started, a transfer recorded, or funded from the account, where the provider pulls the money itself).
   * Transfers in `sending`, `send_unknown` or `send_unseen`: amount plus buffer. Transfers `sent` with no complete
   * entry: the buffer.
   */
  inFlightByHolder(feeAllowance: Usd): Promise<Map<string, Usd>>;
  /** User accounts (available or reserved) below zero; `amount` is how far below, as a positive number. */
  negativeUserBalances(): Promise<Array<{ accountKey: string; userId: string; amount: Usd }>>;
  /**
   * Users whose reserved balance differs from what their open payouts and transfers (any state but completed, failed
   * and returned) hold through their own reserve, release, sent and complete entries.
   */
  reserveMismatches(): Promise<Array<{ userId: string; reserved: Usd; open: Usd }>>;
  /**
   * Payouts that are `completed`, `failed` or `returned` (not `needs_review`), last changed at or before
   * `terminalBefore`, not yet checked against the provider. Oldest first by their last try, else their last change,
   * so a payout the provider could not answer for rotates behind fresh ones. The payout id is the offramp reference.
   * Leaves out a `failed` payout refused at initiate (never initiated, failure reason `initiate_rejected:*`): the
   * offramp answers rejected only after the provider says it holds no such payment. `initiated` is whether we
   * recorded the provider accepting it.
   */
  payoutsToReconcile(terminalBefore: Date, limit: number): Promise<Array<{ id: string; state: PayoutState; initiated: boolean }>>;
  markPayoutReconciled(id: string, at: Date): Promise<void>;
  /** The provider gave no usable answer: the payout stays a candidate, ordered by this time instead of its last change. */
  markPayoutTried(id: string, at: Date): Promise<void>;
  /** Payouts and transfers in a non-terminal state last changed before `before`; `since` is that change. */
  stuck(before: Date): Promise<Array<{ kind: "stuck_payout" | "stuck_transfer"; id: string; userId: string; amount: Usd; since: Date }>>;
  unsupportedDeposits(): Promise<Array<{ id: string; userId: string; rawAmount: bigint; tokenContract: string }>>;
  /**
   * The run's writes (`observe`, `openOrUpdateCase`, `markCleared`, and `appendCaseEvent` given a `runId`) first take
   * the run row `FOR SHARE` and throw `ReconRunNotRunningError` unless it is still `running`: a run marked abandoned
   * writes nothing more.
   */
  /** Stores one observation; once per run, kind and subject. */
  observe(o: ReconObservation): Promise<void>;
  observation(runId: string, kind: ReconCaseKind, subjectKey: string): Promise<ReconObservation | null>;
  /**
   * Opens a case (event `opened`) or updates the subject's unresolved case: last run, amounts, severity (event `seen`).
   * A case that had cleared is un-cleared, and its `seen` carries `recurred: true`. Updating spends no case serial.
   */
  openOrUpdateCase(c: ReconCaseInput): Promise<{ caseId: string; serial: string; opened: boolean }>;
  /** Sets the unresolved case's `cleared_at` once and appends `cleared`. False when none, or already cleared. Never for `payout_mismatch` (D7). */
  markCleared(kind: ReconCaseKind, subjectKey: string, runId: string, at: Date): Promise<boolean>;
  unresolvedSubjects(kind: ReconCaseKind): Promise<string[]>;
  /** Only an `open` case; appends `escalated`. False otherwise. */
  escalate(serial: string, by: string, note: string, at: Date): Promise<boolean>;
  /** Only an unresolved case; appends `resolved`. A resolved case is final (a trigger binds the owner too). */
  resolve(serial: string, r: { by: string; note: string; at: Date; adjustmentId?: string }): Promise<boolean>;
  caseBySerial(serial: string): Promise<ReconCase | null>;
  /** Holds the case row (`FOR UPDATE`) for the rest of the transaction. Null for an unknown id. */
  caseForUpdate(id: string): Promise<ReconCase | null>;
  /** Newest first. */
  listCases(f: { status?: ReconCaseStatus; severity?: ReconCaseSeverity }): Promise<ReconCase[]>;
  /** Oldest first. */
  caseEvents(caseId: string): Promise<ReconCaseEvent[]>;
  /** With `runId`, fenced on that run like the run's other writes (and the run id is added to the detail). */
  appendCaseEvent(caseId: string, e: { at: Date; actor: string; event: ReconCaseEventKind; detail?: Record<string, unknown>; runId?: string }): Promise<void>;
}

// ---- adjustments (Phase 6, D9: maker and checker) -------------------------------------------------------

export type AdjustmentStatus = "proposed" | "approved" | "rejected" | "cancelled";
/** Mirrors `AdjustmentSpec` in @settle/domain, plus `reverse`, which names the approved adjustment it negates. */
export type StoredAdjustmentSpec =
  | { template: "credit_user" | "debit_user"; userId: string; holderKey: string; amount: Usd }
  | { template: "holder_loss" | "holder_surplus"; holderKey: string; amount: Usd }
  | { template: "suspense_to_user"; userId: string; amount: Usd }
  | { template: "fee_wallet_sweep"; amount: Usd }
  | { template: "reverse"; of: string; amount: Usd };
export type AdjustmentTemplate = StoredAdjustmentSpec["template"];

export type Adjustment = {
  id: string;
  /** `ADJ-1001` onwards. */
  serial: string;
  template: AdjustmentTemplate;
  spec: StoredAdjustmentSpec;
  amount: Usd;
  userId: string | null;
  reconCaseId: string | null;
  reversesId: string | null;
  reason: string;
  proposedBy: string;
  proposedAt: Date;
  status: AdjustmentStatus;
  /** Null for an expiry. */
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  entryId: string | null;
};

/**
 * Two-person adjustments. The database refuses an approval or rejection by the maker, any status change but from
 * `proposed`, a change to the spec, amount or maker, and an `adjustment` journal entry with no approved row behind it
 * (all of them binding the owner too). The app role may only read: the admin role writes (Task 11).
 */
export interface AdjustmentRepo {
  /** Template and amount come from the spec; `reversesId` from a `reverse` spec's `of`; `userId` defaults to the spec's. */
  propose(a: { id: string; spec: StoredAdjustmentSpec; userId?: string | null; reconCaseId?: string | null; reason: string; proposedBy: string; proposedAt: Date }): Promise<{ id: string; serial: string }>;
  /** By id (a uuid) or serial. */
  get(idOrSerial: string): Promise<Adjustment | null>;
  /** Newest first. */
  list(f: { status?: AdjustmentStatus }): Promise<Adjustment[]>;
  /** Holds the row (`FOR UPDATE`) for the rest of the transaction. */
  forUpdate(serial: string): Promise<Adjustment | null>;
  /** The `proposed` or `approved` reversal of the adjustment `id`, if any (an index allows one at a time). */
  liveReversalOf(id: string): Promise<Adjustment | null>;
  /** The `proposed` adjustment linked to the case, if any. */
  proposedForCase(caseId: string): Promise<Adjustment | null>;
  /** The approved `holder_surplus` linked to the case with no approved reversal: the surplus it holds in suspense. */
  heldSurplusForCase(caseId: string): Promise<Adjustment | null>;
  /**
   * What the case holds in `settle:suspense`: the sum of the suspense postings of the approved, posted adjustments
   * linked to it (reversals included, as a reversal is linked to its original's case), as a balance (credits in).
   */
  suspenseHeldForCase(caseId: string): Promise<bigint>;
  /** Only from `proposed` (false otherwise). `by` is null for an expiry. */
  decide(id: string, d: { status: "approved" | "rejected" | "cancelled"; by: string | null; at: Date; note: string }): Promise<boolean>;
  /** Records the posted entry, once, on an approved row (false otherwise). Called after `ledger.post`. */
  setEntry(id: string, entryId: string): Promise<boolean>;
}

// ---- admins (Phase 6, D12: their own database role) -----------------------------------------------------

export type AdminStatus = "invited" | "active" | "disabled";
export type Admin = { id: string; email: string; name: string; role: AdminRole; status: AdminStatus; invitedBy: string | null; createdAt: Date };

export type PasskeyAttachment = "platform" | "cross-platform";
/** A stored passkey. Its public key is never logged. */
export type AdminPasskey = {
  id: string;
  adminId: string;
  /** base64url. */
  credentialId: string;
  publicKey: Uint8Array;
  signCount: number;
  transports: string[];
  attachment: PasskeyAttachment | null;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
};

/** A console session. Its token is held only by the browser: the database stores its sha256. */
export type AdminSession = {
  id: string;
  adminId: string;
  /** The passkey that signed it in. */
  passkeyId: string;
  createdAt: Date;
  /** The absolute limit (12 h from sign-in). */
  expiresAt: Date;
  lastSeenAt: Date;
  /** When the admin last confirmed with their passkey (sign-in counts). */
  sudoAt: Date | null;
  revokedAt: Date | null;
  userAgent: string;
};

export type ChallengePurpose = "signin" | "join" | "sudo" | "add_passkey";
/** An internal note on a user. Append-only: never edited or deleted. At most 500 characters. */
export type AdminNote = { id: string; userId: string; adminId: string; text: string; createdAt: Date };

/**
 * Admins, passkeys, sessions, invites, WebAuthn challenges and notes. Only the admin role (`settle_admin_login`)
 * reaches these tables: through the app role every call throws (permission denied). Tokens are stored as sha256
 * only. Writes that can lose a uniqueness race report it as `false` instead of throwing.
 */
export interface AdminRepo {
  adminById(id: string): Promise<Admin | null>;
  /**
   * The admin, its row held `FOR UPDATE` for the rest of the transaction: a per-admin rule (the last live passkey)
   * checked after this cannot be raced by a second transaction on the same admin. Null when unknown.
   */
  lockAdmin(id: string): Promise<Admin | null>;
  /** Case-insensitive: emails are stored lowercased. */
  adminByEmail(email: string): Promise<Admin | null>;
  /** The email is lowercased. False (nothing written) when an admin already has it. */
  insertAdmin(a: { id: string; email: string; name: string; role: AdminRole; status: AdminStatus; invitedBy: string | null; createdAt: Date }): Promise<boolean>;
  /** False for an unknown admin. */
  setRole(id: string, role: AdminRole): Promise<boolean>;
  /** False for an unknown admin. */
  setStatus(id: string, status: AdminStatus): Promise<boolean>;
  /**
   * How many admins are active Owners. Holds every such row (`FOR UPDATE`) for the rest of the transaction, so two
   * Owners demoting or disabling each other at once cannot both pass the "last Owner" check.
   */
  activeOwners(): Promise<number>;
  /** Every admin, oldest first. */
  listAdmins(): Promise<Admin[]>;
  /** False (nothing written) when the credential is already stored. */
  insertPasskey(p: {
    id: string;
    adminId: string;
    credentialId: string;
    publicKey: Uint8Array;
    signCount: number;
    transports: string[];
    attachment: PasskeyAttachment | null;
    name: string;
    createdAt: Date;
  }): Promise<boolean>;
  /** Revoked or not (the caller refuses a revoked one); null when unknown. */
  passkeyByCredential(credentialId: string): Promise<AdminPasskey | null>;
  /** The admin's unrevoked passkeys, oldest first. */
  passkeysOf(adminId: string): Promise<AdminPasskey[]>;
  /**
   * Records a use (the new signature counter and `last_used_at`) in one conditional write: only while the stored
   * counter is below `signCount`, or both are zero (an authenticator without a counter). False when nothing was
   * written: a concurrent use stored a counter at or above this one (a cloned key, D14), or the passkey is unknown.
   */
  touchPasskey(id: string, signCount: number, at: Date): Promise<boolean>;
  /** False when unknown or already revoked. */
  revokePasskey(id: string, at: Date): Promise<boolean>;
  livePasskeyCount(adminId: string): Promise<number>;
  /** `last_seen_at` starts at `createdAt`. */
  insertSession(s: { id: string; adminId: string; tokenSha256: Uint8Array; passkeyId: string; createdAt: Date; expiresAt: Date; sudoAt: Date | null; userAgent: string }): Promise<void>;
  /**
   * The session, only while it is unrevoked, unexpired (`expiresAt > now`) and idle for less than `idleMs`
   * (`lastSeenAt > now - idleMs`); it then moves `lastSeenAt` to `now`. Null otherwise. The caller passes
   * `ADMIN_SESSION.idleMs`, so the idle rule lives in one place.
   */
  sessionByToken(tokenSha256: Uint8Array, now: Date, idleMs: number): Promise<AdminSession | null>;
  /** Only an unrevoked session. False otherwise. */
  setSudo(sessionId: string, at: Date): Promise<boolean>;
  /** False when unknown or already revoked. */
  revokeSession(id: string, at: Date): Promise<boolean>;
  /** Revokes every live session of the admin; returns how many. */
  revokeSessionsOf(adminId: string, at: Date): Promise<number>;
  /** Revokes every live passkey of the admin; returns how many. */
  revokePasskeysOf(adminId: string, at: Date): Promise<number>;
  /** Marks every unused invite of the admin used at `at`, so a superseded link stops joining; returns how many. */
  retireInvites(adminId: string, at: Date): Promise<number>;
  insertInvite(i: { tokenSha256: Uint8Array; adminId: string; expiresAt: Date }): Promise<void>;
  /** Only an unused invite unexpired at `now`; null otherwise. */
  inviteByToken(tokenSha256: Uint8Array, now: Date): Promise<{ adminId: string; expiresAt: Date } | null>;
  /** Marks the invite used, once, while it is unexpired at `at`. False otherwise. */
  useInvite(tokenSha256: Uint8Array, at: Date): Promise<boolean>;
  insertChallenge(c: { id: string; purpose: ChallengePurpose; challenge: string; adminId: string | null; expiresAt: Date }): Promise<void>;
  /**
   * Single-use: marks the challenge used and returns it, only if it has this purpose, is unused and is unexpired at
   * `now`. Null otherwise (and for every later call).
   */
  takeChallenge(id: string, purpose: ChallengePurpose, now: Date): Promise<{ challenge: string; adminId: string | null } | null>;
  /**
   * Deletes up to `limit` rows each of what can never be used again: challenges used or expired at `now`, sessions
   * revoked or past their absolute limit, and invites used or expired. Nothing else purges these tables (the worker
   * has no admin-table access), so the application calls this when it creates a challenge or a session.
   */
  purgeExpired(now: Date, limit: number): Promise<{ challenges: number; sessions: number; invites: number }>;
  /**
   * Ends a user's code lockouts: deletes every `rate_events` row of their sign-in code buckets
   * (`code:contact:{kind}:{value}`, one per contact they hold), their step-up bucket (`stepup:user:{id}`) and each of
   * their recovery attempts' code buckets (`recovery:code:{attemptId}`). Returns how many events it deleted.
   */
  unlockCodes(userId: string): Promise<number>;
  insertNote(n: { id: string; userId: string; adminId: string; text: string; createdAt: Date }): Promise<void>;
  /** Newest first. */
  notesOf(userId: string): Promise<AdminNote[]>;
}

// ---- the console's reads (Phase 6, admin-api only) ---------------------------------------------------------

/** Where a newest-first page continues: strictly before this row. */
export type ConsoleCursor = { at: Date; id: string };
/** The journal's type tabs (D20 of the design): each maps to one or more journal kinds. */
export const JOURNAL_TABS = ["deposit", "cashout", "transfer", "refund", "fee", "adjustment"] as const;
export type JournalTab = (typeof JOURNAL_TABS)[number];

/** One journal entry with every posting, and what it names: a serial, the person, a send's provider reference. */
export type ConsoleJournalLine = {
  entryId: string;
  at: Date;
  kind: JournalDraft["kind"];
  cause: Record<string, string>;
  /** Positive is a debit, negative a credit; in posting order. */
  postings: Array<{ accountKey: string; amount: bigint }>;
  serial: string | null;
  userName: string | null;
  providerRef: string | null;
};

export type ConsoleUserHit = { id: string; username: string; displayName: string; frozen: boolean };
export type ConsoleUserRow = { id: string; username: string; displayName: string; tier: number; frozen: boolean; balance: Usd; createdAt: Date };
export type ConsoleUser = {
  id: string;
  username: string;
  displayName: string;
  tier: number;
  walletStatus: WalletStatus;
  createdAt: Date;
  frozenAt: Date | null;
  moneyOutLockedUntil: Date | null;
};
/** Net effect on the person's balance (available plus reserved, credit positive), by kind of movement. */
export type ConsoleUserBalance = {
  available: Usd;
  reserved: Usd;
  received: Usd;
  transfersIn: Usd;
  transfersOut: Usd;
  cashOuts: Usd;
  fees: Usd;
  refunds: Usd;
  adjustments: Usd;
};
export type ConsoleAttention = {
  kind: "stuck_payout" | "failed_refund_pending" | "dead_letter" | "adjustment_waiting";
  ref: string;
  userName: string | null;
  amount: Usd | null;
  since: Date;
};
export type ConsoleAuditRow = {
  id: string;
  at: Date;
  actor: string;
  action: string;
  subjectId: string;
  note: string | null;
  admin: { id: string; name: string; role: AdminRole } | null;
  category: AuditCategory | null;
  target: string | null;
  before: string | null;
  after: string | null;
  requestId: string | null;
  auth: string | null;
};

/**
 * What the console reads that no other repo serves: summaries, search, lists and pages. Read-only, and through the
 * admin login only (`ops_audit`'s admin columns and the admin tables are the admin role's). Never a contact, an
 * account number or an ID number: contacts are matched exactly, never returned; bank accounts come back by last four.
 */
export interface ConsoleRepo {
  /** The Overview's counts: users (all, and created at or after `since`), and money since `since`. */
  overview(since: Date): Promise<{ usersTotal: number; usersToday: number; moneyIn: Usd; cashedOut: Usd; fees: Usd; assetConversion: Usd }>;
  /** Unresolved discrepancies (open or escalated) per severity, with the oldest's opening time. */
  reconSummary(): Promise<Record<ReconCaseSeverity, { count: number; oldest: Date | null }>>;
  /**
   * What needs a person, oldest first, at most `limit` of each kind: payouts in flight last changed before
   * `stuckBefore`, payouts `returning` (a refund on its way), dead outbox messages, and proposed adjustments.
   */
  attention(stuckBefore: Date, limit: number): Promise<ConsoleAttention[]>;
  /** Users whose username or display name starts with `prefix` (case-insensitive), by username. */
  usersByPrefix(prefix: string, limit: number): Promise<ConsoleUserHit[]>;
  /** The user holding exactly this contact (already normalised), or null. The contact is never returned. */
  userByContact(contact: ContactRef): Promise<ConsoleUserHit | null>;
  /** Exact matches: receipts, payouts and transfers by serial; a payout by id; a transfer by `provider_ref`; deposits by tx hash. */
  findBySerialOrRef(q: string, limit: number): Promise<{
    receipts: Array<{ serial: string; userName: string; amount: Usd; at: Date }>;
    payouts: Array<{ id: string; serial: string; userName: string; amount: Usd; state: PayoutState; at: Date }>;
    transfers: Array<{ id: string; serial: string; userName: string; amount: Usd; state: TransferState; providerRef: string | null; at: Date }>;
    deposits: Array<{ id: string; chain: Chain; txHash: string; userName: string; amount: Usd | null; status: DepositStatus; at: Date }>;
  }>;
  /** Newest first. `q` is a username or display-name prefix; `balance` is available plus reserved. */
  listUsers(f: { q?: string; status?: "active" | "frozen"; before?: ConsoleCursor; limit: number }): Promise<ConsoleUserRow[]>;
  userByUsername(username: string): Promise<ConsoleUser | null>;
  userBalance(userId: string): Promise<ConsoleUserBalance>;
  /** Newest first. `userId`: entries that post to that user's accounts. `from` inclusive, `to` exclusive. */
  journal(f: { tab?: JournalTab; from?: Date; to?: Date; userId?: string; before?: ConsoleCursor; limit: number }): Promise<ConsoleJournalLine[]>;
  journalEntry(entryId: string): Promise<ConsoleJournalLine | null>;
  /** What happened to the thing an entry is for: its payout's or send's events, or its deposit and receipt. Oldest first. */
  entryTimeline(entryId: string): Promise<Array<{ at: Date; label: string; detail: string }>>;
  /** The user's bank accounts by last four only (the number is never opened). */
  bankAccounts(userId: string): Promise<Array<{ id: string; bankCode: string; accountName: string; last4: string; verified: boolean }>>;
  walletAddresses(userId: string): Promise<Array<{ chain: string; address: string }>>;
  /** Newest first. */
  userSessions(userId: string, limit: number): Promise<Array<{ userAgent: string; createdAt: Date; expiresAt: Date; revokedAt: Date | null }>>;
  /** Unrefunded rate events per bucket since `since` (buckets with none are left out). */
  rateCounts(buckets: string[], since: Date): Promise<Record<string, number>>;
  /** Which IDs are verified for the user (`verified_ids`), without any number. */
  verifiedIds(userId: string): Promise<{ nin: boolean; bvn: boolean }>;
  /** The user's unresolved discrepancies, newest first. */
  openReconCasesOf(userId: string): Promise<ReconCase[]>;
  /** Discrepancies, newest first (`openedAt`), a page at a time. */
  reconCases(f: { status?: ReconCaseStatus; severity?: ReconCaseSeverity; before?: ConsoleCursor; limit: number }): Promise<ReconCase[]>;
  /** Adjustments, newest first (`proposedAt`), a page at a time. */
  adjustments(f: { status?: AdjustmentStatus; before?: ConsoleCursor; limit: number }): Promise<Adjustment[]>;
  /** Adjustments by id, in one query (unknown ids are left out). */
  adjustmentsById(ids: string[]): Promise<Map<string, Adjustment>>;
  /** Compliance cases, oldest first (`openedAt`), a page at a time: `after` is the last row of the page before. */
  complianceCases(f: { status?: "open" | "closed"; userId?: string; after?: ConsoleCursor; limit: number }): Promise<ComplianceCase[]>;
  /** The code bucket (`recovery:code:{attemptId}`) of each of the user's recovery attempts not yet expired at `at`. */
  recoveryCodeBuckets(userId: string, at: Date): Promise<string[]>;
  complianceCase(id: string): Promise<ComplianceCase | null>;
  /** Usernames by user id (unknown ids are left out). */
  userNames(ids: string[]): Promise<Map<string, string>>;
  /** Adjustment serials by id. */
  adjustmentSerials(ids: string[]): Promise<Map<string, string>>;
  /** Recon case serials by id. */
  reconCaseSerials(ids: string[]): Promise<Map<string, string>>;
  /**
   * Newest first. `q`: the action, subject or target starts with it (case-insensitive). `by`: an admin id, or `cli` for
   * the rows the ops CLI wrote (no console admin, and not the system's: an expiry's actor is `system`).
   */
  audit(f: { q?: string; by?: string; category?: AuditCategory; before?: ConsoleCursor; limit: number }): Promise<ConsoleAuditRow[]>;
  /** Every stored version of `kind`, oldest first, without its value (read it with `ConfigRepo.atVersion`). */
  configVersions(kind: ConfigKind): Promise<Array<{ version: number; effectiveFrom: Date; actor: string; reason: string; createdAt: Date }>>;
  /** When each admin last used any passkey, by admin id (never used: left out). */
  adminLastSeen(): Promise<Map<string, Date>>;
}

export interface Repos {
  statements: StatementRepo;
  console: ConsoleRepo;
  admin: AdminRepo;
  recon: ReconRepo;
  adjustments: AdjustmentRepo;
  push: PushRepo;
  compliance: ComplianceRepo;
  sanctions: SanctionsRepo;
  recovery: RecoveryRepo;
  withdrawAddresses: WithdrawAddressRepo;
  transfers: TransferRepo;
  payouts: PayoutRepo;
  config: ConfigRepo;
  ops: OpsRepo;
  accounts: AccountRepo;
  deposits: DepositRepo;
  links: LinkRepo;
  ledger: LedgerRepo;
  outbox: OutboxRepo;
  identity: IdentityRepo;
  webhooks: WebhookRepo;
}

/** One transaction per `run`: READ COMMITTED plus explicit locks. Rolls back if `fn` throws. */
export interface UnitOfWork {
  run<T>(fn: (r: Repos) => Promise<T>): Promise<T>;
}

/** What a browser gave when it subscribed. */
export type PushKeys = { endpoint: string; p256dh: string; auth: string };
export type PushDevice = PushKeys & { id: string };

/** A sign-in a notice is about: neither that session nor any other from its browser (when known) is sent it. */
export type PushExcept = { sessionId: string; deviceSha256: string | null };

/**
 * Browser push subscriptions. Each belongs to the session that made it and is live only while that session is
 * (unrevoked, `expiresAt > now`, the same user's).
 */
export interface PushRepo {
  /**
   * Saves the address for this user and session, moving it from whoever had it, in place of any other the session had;
   * keeps the person's newest `max`.
   */
  save(s: PushKeys & { userId: string; sessionId: string; now: Date }, max: number): Promise<void>;
  /** Only the person's own. */
  remove(userId: string, endpoint: string): Promise<void>;
  removeById(id: string): Promise<void>;
  removeOfSession(sessionId: string): Promise<void>;
  /** The person's live subscriptions, oldest first; with `except`, not those of that session or its browser. */
  live(userId: string, now: Date, except?: PushExcept): Promise<PushDevice[]>;
  /** Subscription `id`, only if it is still this person's and live, and not one `except` leaves out. */
  liveOne(id: string, userId: string, now: Date, except?: PushExcept): Promise<PushDevice | null>;
  endpointsOfSession(sessionId: string): Promise<string[]>;
}
