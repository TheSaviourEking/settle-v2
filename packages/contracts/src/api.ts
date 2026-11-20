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

// ---- requests -------------------------------------------------------------------------------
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
export const CreateLinkBody = z.object({
  amount: Money.optional(),
  note: z.string().max(500).optional(),
  expiresAt: Iso.optional(),
});
export const CreateIntentBody = z.object({
  slug: z.string().regex(/^[a-z0-9]{1,32}$/).optional(),
  payerName: z.string().max(200),
  note: z.string().max(500).optional(),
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
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), "set at least one flag");
export const TestScreeningBlockBody = z.object({ address: z.string().min(1).max(128) }).strict();
export const TestTierBody = z.object({ username: z.string().min(1).max(64), tier: z.number().int().min(1).max(3) }).strict();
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
  })
  .strict();
export const ActivityItemJson = z
  .object({
    kind: z.enum(["received", "cash_out"]),
    serial: z.string(),
    amount: Money,
    /** "$10.00" for money received, "−$50.00" for a cash-out (no minus once it is back in the balance). */
    display: z.string(),
    payerName: z.string().nullable(),
    /** "Cash out to GTBank ···6789"; null for money received. */
    label: z.string().nullable(),
    /** A cash-out's outcome for display; null for money received. `back_in_balance` was never a deduction. */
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
/** Exactly what the public may see: no contact, bank or wallet detail. */
export const PublicProfileResponse = z
  .object({
    username: z.string(),
    displayName: z.string(),
    verifiedBank: z.boolean(),
    /** `YYYY-MM`, Lagos time; null when the person hides it. */
    memberSince: z.string().regex(/^\d{4}-\d{2}$/).nullable(),
    /** Receipts on credited deposits (not dust); null when the person hides it. */
    paymentsReceived: z.number().int().nonnegative().nullable(),
    /** The Mark is drawn from the username. */
    markSeed: z.string(),
  })
  .strict();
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
