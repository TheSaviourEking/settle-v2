import { ok, rejected, unknown, usd, type Outcome, type ProviderPayoutStatus } from "@settle/contracts";
import type { OfframpProvider, OfframpView } from "@settle/ports";
import { z } from "zod";
import { parseProviderNgn, parseProviderUsd, usdToDecimal } from "./amounts.js";
import type { Http, Logger } from "./http.js";
import { ownText } from "./outcomes.js";

const MIN_USD = usd(1_000_000n);
const MAX_USD = usd(100_000_000_000n);
const DEPOSIT_TTL_MS = 30 * 60_000;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const STATUSES: Record<string, ProviderPayoutStatus> = {
  AWAITING_DEPOSIT: "awaiting_deposit",
  PROCESSING: "processing",
  SCHEDULED: "scheduled",
  COMPLETED: "completed",
  SUCCESS: "completed",
  FAILED: "failed",
  CANCELLED: "failed",
  REVERSED: "reversed",
  BLOCKED: "blocked",
};

// Requests use numbersAsStrings, so every provider numeric arrives as its source text and is parsed exactly.
const decimal = z.string().regex(/^\d+(\.\d+)?$/);
const quoteData = z.object({
  rate: decimal,
  expiry: z.string().min(1),
  destination: z.object({ amount: decimal }),
});
const paymentData = z.object({
  status: z.string(),
  rate: decimal,
  destination: z.object({ amount: decimal }),
  deposit: z
    .object({ amount: decimal, address: z.string().min(1), expires_at: z.string().optional() })
    .nullable()
    .optional(),
  developer_fee: z.object({ amount_usd: decimal.optional() }).nullable().optional(),
  meta: z.object({ hash: z.string().min(1).optional() }).nullable().optional(),
  created_at: z.string().optional(),
});
type PaymentData = z.infer<typeof paymentData>;

const feeNumber = (bps: number): number | undefined => (Number.isInteger(bps) && bps >= 0 && bps <= 10_000 ? bps / 100 : undefined);

function toView(p: PaymentData): Outcome<OfframpView> {
  const status = STATUSES[p.status];
  if (!status) return unknown("unrecognised status");
  const ngnOut = parseProviderNgn(p.destination.amount);
  if (ngnOut === undefined) return unknown("destination amount is not an exact kobo value");

  let deposit: OfframpView["deposit"] = null;
  if (p.deposit) {
    const amount = parseProviderUsd(p.deposit.amount);
    if (amount === undefined) return unknown("deposit amount is not an exact micro-dollar value");
    const expiresAt = new Date(p.deposit.expires_at ?? (p.created_at ? new Date(p.created_at).getTime() + DEPOSIT_TTL_MS : NaN));
    if (Number.isNaN(expiresAt.getTime())) return unknown("deposit has no usable expiry");
    deposit = { address: p.deposit.address, amount, expiresAt };
  }

  let feeUsd: OfframpView["feeUsd"] = null;
  if (p.developer_fee?.amount_usd !== undefined) {
    const fee = parseProviderUsd(p.developer_fee.amount_usd);
    if (fee === undefined) return unknown("developer fee is not an exact micro-dollar value");
    feeUsd = fee;
  }
  return ok({ status, providerRate: p.rate, ngnOut, deposit, feeUsd, depositTxHash: p.meta?.hash ?? null });
}

export function createOfframp(http: Http, log: Logger, callbackUrl: string, quoteFeeRecipient?: string): OfframpProvider {
  const status = async (payoutId: string): Promise<Outcome<OfframpView>> => {
    const r = await http.request({
      method: "GET",
      path: "/payment/status",
      query: { reference: payoutId },
      schema: paymentData,
      // Auth failures come back as PROVIDER_REJECTED whatever this says; everything else is judged below.
      rejectCode: "STATUS_REJECTED",
      numbersAsStrings: true,
    });
    if (r.kind === "ok") return toView(r.value);
    if (r.kind === "rejected" && r.code === "PROVIDER_REJECTED") return ownText(r);
    // Only a genuine "not found" is a verdict about the payout. Any other 4xx tells us nothing.
    if (r.kind === "rejected" && /payment.{0,20}not found/i.test(r.message)) return ownText(rejected("PAYOUT_NOT_FOUND", ""));
    return unknown("provider unavailable");
  };

  return {
    manifest: {
      provider: "onswitch",
      corridors: [{ country: "NG", currency: "NGN", minUsd: MIN_USD, maxUsd: MAX_USD }],
      funding: ["deposit_address", "from_account"],
    },

    async quote({ amount, country, asset, feeBps }) {
      const developerFee = feeNumber(feeBps);
      if (developerFee === undefined) return rejected("INVALID_FEE", "fee must be whole basis points between 0 and 10000");
      if (amount <= 0n) return rejected("INVALID_AMOUNT", "amount must be positive");
      if (amount < MIN_USD || amount > MAX_USD) return rejected("AMOUNT_OUT_OF_RANGE", "amount is outside the corridor limits");
      const r = await http.request({
        method: "POST",
        path: "/offramp/quote",
        body: {
          amount: usdToDecimal(amount),
          country,
          asset,
          currency: "NGN",
          channel: "BANK",
          developer_fee: developerFee,
          ...(quoteFeeRecipient ? { developer_recipient: quoteFeeRecipient } : {}),
        },
        schema: quoteData,
        numbersAsStrings: true,
      });
      if (r.kind !== "ok") return ownText(r);
      const ngnOut = parseProviderNgn(r.value.destination.amount);
      if (ngnOut === undefined) return unknown("quoted destination amount is not an exact kobo value");
      const expiresAt = new Date(r.value.expiry);
      if (Number.isNaN(expiresAt.getTime())) return unknown("quote expiry is not a date");
      return ok({ providerRate: r.value.rate, ngnOut, expiresAt });
    },

    async initiate(i) {
      const developerFee = feeNumber(i.feeBps);
      if (developerFee === undefined) return rejected("INVALID_FEE", "fee must be whole basis points between 0 and 10000");
      if (i.amount <= 0n) return rejected("INVALID_AMOUNT", "amount must be positive");
      if (i.amount < MIN_USD || i.amount > MAX_USD) return rejected("AMOUNT_OUT_OF_RANGE", "amount is outside the corridor limits");
      if (!EVM_ADDRESS.test(i.refundAddress) || !EVM_ADDRESS.test(i.feeRecipient)) {
        return rejected("INVALID_ADDRESS", "refund and fee addresses must be base addresses");
      }
      const { accountNumber } = i.beneficiary;
      const last4 = accountNumber.slice(-4);
      // Logs carry last4 only, and provider text is never logged or returned (it may echo the account number).
      log.info("onswitch.offramp_initiate", { payoutId: i.payoutId, mode: i.funding.mode, last4 });

      const r = await http.request({
        method: "POST",
        path: "/offramp/initiate",
        body: {
          reference: i.payoutId,
          amount: usdToDecimal(i.amount),
          country: "NG",
          asset: i.asset,
          currency: "NGN",
          channel: "BANK",
          beneficiary: {
            holder_type: "INDIVIDUAL",
            holder_name: i.beneficiary.accountName,
            account_number: accountNumber,
            bank_code: i.beneficiary.bankCode,
          },
          sender_name: i.senderName,
          narration: i.narration,
          reason: "PERSONAL_TRANSFER",
          refund_address: i.refundAddress,
          callback_url: callbackUrl,
          developer_fee: developerFee,
          developer_recipient: i.feeRecipient,
          ...(i.funding.mode === "from_account" ? { wallet: i.funding.providerAccountId } : {}),
        },
        schema: paymentData,
        rejectCode: "INITIATE_REJECTED",
        numbersAsStrings: true,
      });
      if (r.kind === "ok") return toView(r.value);
      if (r.kind === "unknown") return ownText(r);
      // Our credentials are wrong: the status read would fail the same way.
      if (r.code === "PROVIDER_REJECTED") return ownText(r);
      // Any other refusal may be the answer to a repeat (the duplicate wording is not reliable): the payout
      // id is the reference, so read the payment before concluding it does not exist.
      log.info("onswitch.offramp_initiate_refused_checking_status", { payoutId: i.payoutId, last4 });
      const existing = await status(i.payoutId);
      if (existing.kind === "ok") return existing;
      if (existing.kind === "rejected" && existing.code === "PAYOUT_NOT_FOUND") {
        // A decline, not an auth failure: PROVIDER_REJECTED stays reserved for refused credentials.
        return rejected("PAYOUT_DECLINED", "provider declined the payout");
      }
      return unknown("provider refused the initiate and the payment could not be read");
    },

    status,
  };
}
