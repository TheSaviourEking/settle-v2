import { z } from "zod";

/**
 * Wire schemas for the v1 HTTP API. Money is a decimal string of micro-USD (6 decimals) in both
 * directions, never a JSON number; `display` is a formatted convenience for humans.
 */

export const Money = z.string().regex(/^\d{1,30}$/, "amount must be whole micro-units");
const Iso = z.string().datetime({ offset: true });
const Id = z.string().uuid();

// ---- errors ---------------------------------------------------------------------------------
export const ErrorResponse = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

// ---- shared shapes --------------------------------------------------------------------------
/** A person's name as the identity checks compare it. Ports and domain import this type from here. */
export type PersonName = { first: string; middle: string | null; last: string };
/** One field of an ID confirmation: whether it matched, and how sure the provider is (0 to 100), if it says. */
export type FieldMatch = { match: boolean; confidence: number | null };
/**
 * Whether a name and date of birth belong to an ID number (`KycProvider.confirmId`), field by field. The record
 * itself is never returned. `dob` is null when none was sent or none came back. The verdict is ours (`confirmVerdict`).
 */
export type IdConfirmation = { firstName: FieldMatch; lastName: FieldMatch; dob: FieldMatch | null };

/** Where a recovery attempt stands. Every recovery step's response is `{ step }`. */
export const RECOVERY_STEPS = ["identity", "contact", "verify", "awaiting_review", "done", "dead"] as const;
export type RecoveryStep = (typeof RECOVERY_STEPS)[number];
export const RecoveryResponse = z.object({ step: z.enum(RECOVERY_STEPS) }).strict();
/**
 * `POST /v1/recovery/start` and `GET /v1/recovery`: no step at the bank form, else `{ step }`, and `photo`, whether
 * the photo-of-ID route is offered (the provider's, the same for every account: nothing about the account).
 */
export const RecoveryStatusResponse = z.object({ step: z.enum(RECOVERY_STEPS).optional(), photo: z.boolean() }).strict();

/**
 * Settings > Limits. Amounts are micro-USD strings, as in the cash-out options; `usedTodayUsd`/`remainingUsd`
 * follow the money-out rules and `resetsAt` is the next Lagos midnight. `label` is what a tier asks for, from the
 * country config. `next` is the lowest tier above that is switched on.
 */
export type LimitsView = {
  tier: number;
  out: { dailyUsd: string; perTxUsd: string; usedTodayUsd: string; remainingUsd: string; resetsAt: string };
  tiers: Array<{ tier: number; dailyUsd: string; label: string }>;
  next: { tier: number; dailyUsd: string } | null;
  /** As the money-out gates decide it: a freeze wins; `locked` with a null `lockedUntil` is a lock with no valid end. */
  moneyOut: { frozen: boolean; locked: boolean; lockedUntil: string | null };
};

/**
 * Settings > Verify (`GET /v1/verify`). `idKinds` are the fields the Tier 2 form asks for, in order (`["nin", "bvn"]`,
 * or `["nin"]` with `tier2RequiresBvn` off), and `[]` when the provider cannot answer one of them; the web names
 * them from the country config. `pending` is a tier check still with the provider (never a recovery check);
 * `inReview` is an identity case a person is looking at. `missing` is the Tier 2 IDs a user at Tier 2 or above
 * still lacks under today's rules (`[]` at Tier 1).
 */
export type VerificationView = {
  tier: number;
  pending: { checkId: string; since: string } | null;
  inReview: boolean;
  idKinds: string[];
  missing: string[];
  tier3Enabled: boolean;
  /** Whether recovery by a photo of an ID is offered (the provider's; the same as the recovery page's `photo`). */
  recoveryPhoto: boolean;
  /**
   * The newest tier check was refused and the person has no email to be told on: which words to show. Null for
   * anyone with an email, and once a newer check is made or the tier it was for is reached.
   */
  refused: "document" | "id" | "id_pair" | null;
};

// ---- requests -------------------------------------------------------------------------------
/** Tier 2: the NIN, and the BVN (null when `tier2RequiresBvn` is off). The 11-digit rules are the use case's, in its words. */
export const VerifyIdBody = z.object({ nin: z.string().max(32), bvn: z.string().max(32).nullable() }).strict();
/** Recovery step 1: the bank account the person cashed out to. */
export const RecoveryBankBody = z.object({ bankCode: z.string().min(1).max(16), accountNumber: z.string().min(1).max(32) }).strict();
/** Recovery step 2: one ID. `kind` is checked by the use case ("nin" or "bvn"), in its words. */
export const RecoveryIdentityBody = z.object({ kind: z.string().max(16), number: z.string().max(32) }).strict();
/** Recovery step 3: the new email or phone, as at sign-in. */
export const RecoveryContactBody = z.object({ contact: z.string().min(1).max(254) }).strict();
/** Recovery step 4: the code sent to the new contact. */
export const RecoveryVerifyBody = z.object({ code: z.string().min(1).max(16) }).strict();
/** "It wasn't me": the token from the contact-changed message. An unknown or over-long token answers as expired. */
export const NotMeBody = z.object({ token: z.string().min(1).max(512) }).strict();
/** `GET /v1/not-me/status?t=`: the same token, read-only. */
export const NotMeStatusQuery = z.object({ t: z.string().min(1).max(512) });
export const RequestCodeBody = z.object({ contact: z.string().min(1).max(254) });
export const VerifyCodeBody = z.object({ contact: z.string().min(1).max(254), code: z.string().min(1).max(16) });
export const SignupBody = z.object({
  ticket: z.string().min(1).max(256),
  username: z.string().min(1).max(64),
  bankCode: z.string().min(1).max(16),
  accountNumber: z.string().min(1).max(32),
});
export const ResolveBankBody = z.object({ bankCode: z.string().min(1).max(16), accountNumber: z.string().min(1).max(32) });
/** Strict: the code goes to the account's own contact, so a `contact` (or any other) field is a 400. */
export const StepUpCodeBody = z.object({ purpose: z.enum(["cash_out", "send", "withdraw", "add_withdraw_address"]), subjectId: z.string().min(1).max(128) }).strict();
/** `amountUsd` is whole micro-USD, like every other amount on the wire. The user comes from the session, never the body. */
export const CashoutQuoteBody = z.object({ amountUsd: Money, bankAccountId: z.string().min(1).max(64) });
/** Confirms a quote with the step-up code sent for it. The user comes from the session, never the body. */
export const CashoutConfirmBody = z.object({ quoteId: z.string().min(1).max(64), code: z.string().min(1).max(16) });
/** A note's most characters (code points), as the server keeps it (links, requests, intents and sends). */
export const NOTE_MAX_CHARS = 80;
/** A note on the wire: at most 80 characters, counted like the server (code points, not UTF-16 units). */
const Note = z.string().refine((v) => [...v].length <= NOTE_MAX_CHARS, { message: `at most ${NOTE_MAX_CHARS} characters` });
/** Strict: the owner is the session. `requestFrom` is a username, never a user id, and any other field (a `userId`) is a 400. */
export const CreateLinkBody = z
  .object({
    amount: Money.optional(),
    note: Note.optional(),
    expiresAt: Iso.optional(),
    requestFrom: z.string().min(1).max(64).optional(),
  })
  .strict();
/** People and transfers: every body is strict, so a `userId` (or any recipient id) is a 400. The person is named by username or saved-address id. */
export const SendQuoteBody = z
  .object({ username: z.string().min(1).max(64), amount: Money, note: Note.optional(), linkId: Id.optional() })
  .strict();
export const TransferConfirmBody = z.object({ quoteId: z.string().min(1).max(64), code: z.string().min(1).max(16) }).strict();
export const WithdrawQuoteBody = z.object({ addressId: z.string().min(1).max(64), amount: Money }).strict();
export const CheckAddressBody = z.object({ address: z.string().min(1).max(128), label: z.string().max(200).optional() }).strict();
export const AddAddressBody = z.object({ pendingId: z.string().min(1).max(64), code: z.string().min(1).max(16) }).strict();
export const PrivacyBody = z
  .object({ showMemberSince: z.boolean().optional(), showPaymentsReceived: z.boolean().optional() })
  .strict()
  .refine((b) => b.showMemberSince !== undefined || b.showPaymentsReceived !== undefined, "set at least one switch");
/** `GET` and `PATCH /v1/notifications`. Strict: money and security messages have no switch to send. */
const notificationFields = { requests: z.boolean(), limits: z.boolean(), statement: z.boolean(), hideAmounts: z.boolean() };
export const NotificationPrefsBody = z
  .object(notificationFields)
  .partial()
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), "set at least one switch");
/** `hasEmail` is read-only: these messages go by email, and an account may have none. */
/**
 * `pushKey`: the public key a browser subscribes with, or null when push isn't set up. `pushHere`: the SHA-256 (hex) of
 * each push address registered to the session that is asking, so a browser can tell whether its own is one of them.
 */
export const NotificationPrefsResponse = z
  .object({ ...notificationFields, hasEmail: z.boolean(), pushKey: z.string().nullable(), pushHere: z.array(z.string()), pushOwner: z.string().nullable() })
  .strict();
export const CreateIntentBody = z.object({
  slug: z.string().regex(/^[a-z0-9]{1,32}$/).optional(),
  payerName: z.string().max(200),
  note: Note.optional(),
  amount: Money,
});
export const ActivityQuery = z
  .object({
    after_at: Iso.optional(),
    after_serial: z.string().regex(/^STL-[0-9A-HJKMNP-TV-Z]{4}-[0-9]{4}$/).optional(),
    limit: z
      .string()
      .regex(/^\d{1,3}$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(100))
      .optional(),
  })
  .refine((q) => (q.after_at === undefined) === (q.after_serial === undefined), {
    message: "after_at and after_serial go together",
  });
export const ChainHookBody = z.object({
  chain: z.enum(["base", "ethereum", "bsc", "solana"]),
  txHash: z.string().min(1).max(128),
});
export const TestEmitBody = z.object({ to: z.string().min(1).max(128), amount: Money });
/** Fake surface only: which feature flags to override. At least one. */
export const TestFlagsBody = z
  .object({
    payoutsPaused: z.boolean().optional(),
    offrampFromAccount: z.boolean().optional(),
    sendsPaused: z.boolean().optional(),
    withdrawalsEnabled: z.boolean().optional(),
    tier2Enabled: z.boolean().optional(),
    tier3Enabled: z.boolean().optional(),
    recoveryEnabled: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), "set at least one flag");
const TestPersonName = z.object({ first: z.string().min(1).max(64), middle: z.string().min(1).max(64).nullable(), last: z.string().min(1).max(64) }).strict();
/** Fake surface only: the identity a fake BVN or NIN lookup returns, and a BVN confirmation checks against. */
export const TestKycIdentityBody = z
  .object({ kind: z.enum(["bvn", "nin"]), number: z.string().min(1).max(32), name: TestPersonName, dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional() })
  .strict();
/** Fake surface only: what the next document-result read returns. */
export const TestKycDocumentResultBody = z
  .object({ providerRef: z.string().min(1).max(128), status: z.enum(["pending", "approved", "rejected", "review"]), name: TestPersonName.optional() })
  .strict();
/** Fake surface only: a person's decision on a check, through the same code as `ops kyc:decide` (actor `test`). */
export const TestKycDecideBody = z.object({ checkId: z.string().uuid(), decision: z.enum(["approve", "reject"]) }).strict();
/** Fake surface only: how a person with this last name screens. */
export const TestScreeningPersonBody = z.object({ lastName: z.string().min(1).max(64), result: z.enum(["clear", "review", "blocked"]) }).strict();
/** Fake surface only: pins an address's token balance on the fake chain, over what its recorded transfers add up to. */
export const TestChainBalanceBody = z
  .object({ chain: z.enum(["base", "ethereum", "bsc", "solana"]), address: z.string().min(1).max(128), asset: z.enum(["USDC", "USDT"]), amount: Money })
  .strict();
export const TestScreeningBlockBody = z.object({ address: z.string().min(1).max(128) }).strict();
export const TestTierBody = z.object({ username: z.string().min(1).max(64), tier: z.number().int().min(1).max(3) }).strict();
export const TestFrozenBody = z.object({ username: z.string().min(1).max(64) }).strict();
export const TestRipenBody = z.object({ username: z.string().min(1).max(64), address: z.string().min(1).max(128) }).strict();
export const TestConfirmBody = z.object({ txHash: z.string().min(1).max(128), n: z.number().int().min(1).max(1_000_000) });

// ---- responses ------------------------------------------------------------------------------
export const SentResponse = z.object({ sent: z.literal(true) });
export const VerifyResponse = z.union([
  z.object({ kind: z.literal("session"), token: z.string().optional() }),
  z.object({ kind: z.literal("signup"), ticket: z.string() }),
]);
export const SignupResponse = z.object({ kind: z.literal("session"), token: z.string().optional() });
export const AvailableResponse = z.object({ available: z.boolean() });
export const BanksResponse = z.object({ banks: z.array(z.object({ code: z.string(), name: z.string() })) });
export const ResolveResponse = z.object({ accountName: z.string() });
export const MeResponse = z
  .object({
    username: z.string(),
    displayName: z.string(),
    tier: z.number().int(),
    walletStatus: z.enum(["pending", "ready", "needs_review"]),
    balance: Money.or(z.string().regex(/^-\d+$/)),
    display: z.string(),
    /** Tier 2 or above with withdrawals switched on. */
    canWithdraw: z.boolean(),
    /** As the money-out gates decide it (`moneyOutStatus`): a freeze wins over a lock. */
    frozen: z.boolean(),
    /** `true` with a null `moneyOutLockedUntil` is a lock with no valid end: say "can't leave right now", no time. */
    locked: z.boolean(),
    moneyOutLockedUntil: Iso.nullable(),
    /** The kill switches, for the paused banner. */
    paused: z.object({ sends: z.boolean(), payouts: z.boolean() }).strict(),
  })
  .strict();
export const ActivityItemJson = z
  .object({
    kind: z.enum(["received", "cash_out", "sent", "withdrawal"]),
    serial: z.string(),
    amount: Money,
    /** "$10.00" for money received, "−$50.00" for money out (no minus once it is back in the balance). For a send or withdrawal the amount is what was paid, or the attempted amount once it failed. */
    display: z.string(),
    payerName: z.string().nullable(),
    /** "Cash out to GTBank ···6789", "Sent to Tunde", "Sent to a saved address ···ab34", or "From @ada" for a received send; null for any other payment. */
    label: z.string().nullable(),
    /** Money out's outcome for display; null for money received. `back_in_balance` was never a deduction. */
    status: z.enum(["on_its_way", "delayed", "arrived", "coming_back", "back_in_balance", "checking"]).nullable(),
    createdAt: Iso,
  })
  .strict();
export const ActivityResponse = z.object({ items: z.array(ActivityItemJson) }).strict();
export const LinkJson = z
  .object({
    id: Id,
    slug: z.string().nullable(),
    amount: Money.nullable(),
    display: z.string().nullable(),
    note: z.string().nullable(),
    expiresAt: Iso.nullable(),
    status: z.enum(["open", "paid", "closed"]),
  })
  .strict();
export const CreateLinkResponse = z.object({ id: Id, slug: z.string() }).strict();
export const ListLinksResponse = z.object({ links: z.array(LinkJson) }).strict();
export const CloseLinkResponse = z.object({ status: z.literal("closed") }).strict();
/** Fees and limits as the public site shows them: the config in effect, nothing about any person. Money is micro-USD. */
export const PublicPricingResponse = z
  .object({
    feeBps: z.number().int().nonnegative(),
    minUsd: z.string().regex(/^\d+$/).nullable(),
    quoteTtlSeconds: z.number().int().nonnegative(),
    tiers: z.array(z.object({ tier: z.number().int().min(1).max(3), dailyUsd: z.string().regex(/^\d+$/), open: z.boolean() }).strict()).length(3),
    tier2RequiresBvn: z.boolean(),
  })
  .strict();
/** Exactly what the public may see: no contact, bank or wallet detail. */
export const PublicProfileResponse = z
  .object({
    username: z.string(),
    displayName: z.string(),
    verifiedBank: z.boolean(),
    /** The person's ID number was checked against their name (Tier 2 or above). */
    identityVerified: z.boolean(),
    /** `YYYY-MM`, Lagos time; null when the person hides it. */
    memberSince: z.string().regex(/^\d{4}-\d{2}$/).nullable(),
    /** Receipts on credited deposits (not dust); null when the person hides it. */
    paymentsReceived: z.number().int().nonnegative().nullable(),
    /** The Mark is drawn from the username. */
    markSeed: z.string(),
  })
  .strict();
/** `GET /v1/verify` (`VerificationView`). */
export const VerificationResponse = z
  .object({
    tier: z.number().int(),
    pending: z.object({ checkId: Id, since: Iso }).strict().nullable(),
    inReview: z.boolean(),
    idKinds: z.array(z.enum(["nin", "bvn"])),
    missing: z.array(z.enum(["nin", "bvn"])),
    tier3Enabled: z.boolean(),
    recoveryPhoto: z.boolean(),
    refused: z.enum(["document", "id", "id_pair"]).nullable(),
  })
  .strict();
/** `GET /v1/limits` (`LimitsView`): micro-USD strings. */
export const LimitsResponse = z
  .object({
    tier: z.number().int(),
    out: z.object({ dailyUsd: Money, perTxUsd: Money, usedTodayUsd: Money, remainingUsd: Money, resetsAt: Iso }).strict(),
    tiers: z.array(z.object({ tier: z.number().int(), dailyUsd: Money, label: z.string() }).strict()),
    next: z.object({ tier: z.number().int(), dailyUsd: Money }).strict().nullable(),
    moneyOut: z.object({ frozen: z.boolean(), locked: z.boolean(), lockedUntil: Iso.nullable() }).strict(),
  })
  .strict();
/** `POST /v1/me/recovery-checkup`. */
export const RecoveryCheckupResponse = z.object({ checkedAt: Iso }).strict();
/** `POST /v1/verify/id`: the tier after the try (1 when the ID was stored but the rules in force ask for more), or held for a person. */
export const VerifyIdResponse = z.union([z.object({ tier: z.union([z.literal(1), z.literal(2), z.literal(3)]) }).strict(), z.object({ review: z.literal(true) }).strict()]);
/** `GET /v1/not-me/status`: read-only, for the page's first paint. */
export const NotMeStatusResponse = z.object({ status: z.enum(["live", "used", "expired"]) }).strict();
/** `POST /v1/not-me`: never a contact (pre-flight C18). */
/** `POST /v1/not-me`: frozen, and what was put back (`all`, `partial` or `none`); never a contact. */
export const NotMeResponse = z.object({ frozen: z.literal(true), restored: z.enum(["all", "partial", "none"]) }).strict();
/** `POST /v1/not-me/device`: every sign-in from that device is ended. Nothing left to end, or not a link, is NOT_ME_USED. */
export const NotMeDeviceResponse = z.object({ signedOut: z.literal(true) }).strict();
export const PersonResponse = z.object({ username: z.string(), displayName: z.string(), verifiedBank: z.literal(true) }).strict();
export const RecentPeopleResponse = z
  .object({ people: z.array(z.object({ username: z.string(), displayName: z.string(), lastSentAt: Iso }).strict()) })
  .strict();
const MoneyDisplay = z.object({ amount: z.string(), networkCost: z.string(), total: z.string() }).strict();
export const SendQuoteResponse = z
  .object({
    quoteId: z.string(),
    amount: Money,
    networkCost: Money,
    total: Money,
    display: MoneyDisplay,
    recipient: z.object({ username: z.string(), displayName: z.string() }).strict(),
    expiresAt: Iso,
  })
  .strict();
export const WithdrawQuoteResponse = z
  .object({
    quoteId: z.string(),
    amount: Money,
    networkCost: Money,
    total: Money,
    display: MoneyDisplay,
    /** The saved address as the confirm screen shows it: a label and a shortened address. */
    address: z.object({ id: z.string(), label: z.string().nullable(), address: z.string() }).strict(),
    expiresAt: Iso,
  })
  .strict();
/** What a confirmed send or withdrawal says; an internal state never crosses the wire. */
export const TransferStatusJson = z.enum(["on_its_way", "arrived", "checking", "back_in_balance"]);
export const TransferConfirmResponse = z.object({ transferId: z.string(), serial: z.string(), status: TransferStatusJson }).strict();
export const TransferResponse = z
  .object({
    id: z.string(),
    serial: z.string(),
    kind: z.enum(["send", "withdraw"]),
    status: TransferStatusJson,
    amount: Money,
    networkCost: Money,
    charged: Money.nullable(),
    /** What the sender paid; 0 for a transfer that failed (the money is back in the balance). */
    total: Money,
    display: z.object({ amount: z.string(), networkCost: z.string(), total: z.string() }).strict(),
    recipient: z.union([
      z.object({ username: z.string(), displayName: z.string() }).strict(),
      z.object({ address: z.string(), label: z.string().nullable() }).strict(),
    ]),
    note: z.string().nullable(),
    createdAt: Iso,
    completedAt: Iso.nullable(),
  })
  .strict();
/** The one place a full address is shown: to its owner, in Settings. */
export const WithdrawAddressJson = z
  .object({ id: z.string(), label: z.string().nullable(), address: z.string(), usableFrom: Iso, coolingOff: z.boolean() })
  .strict();
export const WithdrawAddressesResponse = z.object({ addresses: z.array(WithdrawAddressJson) }).strict();
export const CheckAddressResponse = z.object({ pendingId: z.string(), expiresAt: Iso }).strict();
export const RemoveAddressResponse = z.object({ removed: z.literal(true) }).strict();
const RequestPerson = z.object({ username: z.string(), displayName: z.string() }).strict();
export const RequestsResponse = z
  .object({
    sent: z.array(
      z
        .object({
          id: Id,
          slug: z.string().nullable(),
          amount: Money,
          display: z.string(),
          note: z.string().nullable(),
          expiresAt: Iso.nullable(),
          status: z.enum(["waiting", "paid", "expired", "closed"]),
          requestedFrom: RequestPerson.nullable(),
          paidAt: Iso.nullable(),
        })
        .strict(),
    ),
    forYou: z.array(
      z.object({ id: Id, from: RequestPerson, amount: Money, display: z.string(), note: z.string().nullable(), expiresAt: Iso.nullable() }).strict(),
    ),
  })
  .strict();
export const DismissRequestResponse = z.object({ dismissed: z.literal(true) }).strict();
export const PrivacyResponse = z.object({ showMemberSince: z.boolean(), showPaymentsReceived: z.boolean() }).strict();
export const CreateIntentResponse = z
  .object({
    intentId: Id,
    addresses: z.array(z.object({ chain: z.string(), address: z.string() }).strict()),
    expiresAt: Iso,
  })
  .strict();
export const IntentStatusResponse = z
  .object({ status: z.enum(["waiting", "received"]), receiptSerial: z.string().optional() })
  .strict();
export const ReceiptResponse = z
  .object({
    serial: z.string(),
    amount: Money,
    display: z.string(),
    payerName: z.string().nullable(),
    recipient: z.object({ username: z.string(), displayName: z.string() }).strict(),
    createdAt: Iso,
  })
  .strict();
export const PublicLinkResponse = z
  .object({
    amount: Money.nullable(),
    display: z.string().nullable(),
    note: z.string().nullable(),
    status: z.enum(["open", "paid", "closed"]),
    expiresAt: Iso.nullable(),
  })
  .strict();
