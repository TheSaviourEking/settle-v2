import { ok, rejected, unknown, usd, type Outcome, type ProviderPayoutStatus } from "@settle/contracts";
import type { OfframpProvider, OfframpView } from "@settle/ports";
import { z } from "zod";
import { parseProviderNgn, parseProviderUsd, usdToDecimal } from "./amounts.js";
import type { Http, Logger } from "./http.js";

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

/** A duplicate `reference` is an undocumented 400 message; the match is deliberately loose (see the fixture's `_source`). */
const isDuplicateReference = (message: string): boolean => /reference/i.test(message) && /(already|exist|duplicate)/i.test(message);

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
      rejectCode: "PAYOUT_NOT_FOUND",
      numbersAsStrings: true,
    });
    return r.kind === "ok" ? toView(r.value) : r;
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
      if (r.kind !== "ok") return r;
      const ngnOut = parseProviderNgn(r.value.destination.amount);
      if (ngnOut === undefined) return unknown("quoted destination amount is not an exact kobo value");
      const expiresAt = new Date(r.value.expiry);
      if (Number.isNaN(expiresAt.getTime())) return unknown("quote expiry is not a date");
      return ok({ providerRate: r.value.rate, ngnOut, expiresAt });
    },

    async initiate(i) {
      const developerFee = feeNumber(i.feeBps);
      if (developerFee === undefined) return rejected("INVALID_FEE", "fee must be whole basis points between 0 and 10000");
      if (i.amount < MIN_USD || i.amount > MAX_USD) return rejected("AMOUNT_OUT_OF_RANGE", "amount is outside the corridor limits");
      if (!EVM_ADDRESS.test(i.refundAddress) || !EVM_ADDRESS.test(i.feeRecipient)) {
        return rejected("INVALID_ADDRESS", "refund and fee addresses must be base addresses");
      }
      const { accountNumber } = i.beneficiary;
      const last4 = accountNumber.slice(-4);
      // Never the full account number in a log or in text we return: the provider may echo it.
      const mask = (m: string) => m.split(accountNumber).join(`******${last4}`);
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
        numbersAsStrings: true,
      });
      if (r.kind === "ok") return toView(r.value);
      if (r.kind === "unknown") return r;
      if (isDuplicateReference(r.message)) {
        // Our payout id is the reference: the payment exists, so read it instead of creating it again.
        log.info("onswitch.offramp_duplicate_reference", { payoutId: i.payoutId });
        const existing = await status(i.payoutId);
        return existing.kind === "ok" ? existing : unknown("duplicate reference, but reading the existing payment failed");
      }
      return rejected(r.code, mask(r.message));
    },

    status,
  };
}
