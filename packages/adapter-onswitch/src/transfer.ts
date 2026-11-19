import { ok, rejected, unknown } from "@settle/contracts";
import type { WalletProvider } from "@settle/ports";
import { z } from "zod";
import { parseProviderUsd, usdToDecimal } from "./amounts.js";
import type { Http, Logger } from "./http.js";
import { ownText } from "./outcomes.js";

/** Statuses a 2xx transfer may carry: the documented `processing`, and the success words the provider uses elsewhere. */
const SUCCESS_STATUSES = new Set(["processing", "completed", "successful"]);
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

// Numbers arrive as source text (numbersAsStrings), so the fee is parsed exactly.
const transferData = z.object({
  status: z.string().optional(),
  reference: z.string().min(1).optional(),
  transaction_hash: z.string().min(1).optional(),
  fee: z.object({ amount: z.string().regex(/^\d+(\.\d+)?$/) }).nullable().optional(),
});

/** The code of a definitive refusal: a 4xx carrying the provider's refusal envelope. */
export const TRANSFER_REFUSED = "TRANSFER_REFUSED";

/**
 * `POST /wallet/transfer` moves money and has no reference or idempotency key. It is sent exactly once:
 * `Http.request` never retries, and nothing here does either. Any transport failure, 5xx, 408 or 429
 * is `unknown` (the money may have moved) and is left to the caller to reconcile, never to repeat.
 * A `rejected` releases the reserve, so it is returned only for our own input checks (`INVALID_*`, no
 * call made) and for a 4xx refusal envelope. A 2xx with `success: false`, a 4xx without the envelope,
 * and a 401/403 are `unknown`: the chain decides.
 */
export function createTransfer(http: Http, log: Logger): WalletProvider["transfer"] {
  return async ({ providerAccountId, to, asset, amount }) => {
    if (amount <= 0n) return rejected("INVALID_AMOUNT", "amount must be positive");
    if (!EVM_ADDRESS.test(to)) return rejected("INVALID_ADDRESS", "recipient is not a valid base address");
    const r = await http.request({
      method: "POST",
      path: "/wallet/transfer",
      body: { wallet_id: providerAccountId, asset, recipient: to, amount: usdToDecimal(amount) },
      schema: transferData,
      rejectCode: TRANSFER_REFUSED,
      numbersAsStrings: true,
      strictRefusal: true,
    });
    if (r.kind !== "ok") return ownText(r);
    if (!SUCCESS_STATUSES.has(r.value.status ?? "")) {
      return unknown("transfer response status is not a recognised success");
    }
    const providerRef = r.value.reference ?? null;
    const txHash = r.value.transaction_hash ?? null;
    // The provider accepted something but gave us nothing to find it by: it may have moved money.
    if (providerRef === null && txHash === null) {
      log.error("onswitch.transfer_no_reference", { providerAccountId });
      return unknown("transfer accepted but the response carried no reference or hash");
    }
    let feeUsd = null;
    if (r.value.fee?.amount !== undefined) {
      feeUsd = parseProviderUsd(r.value.fee.amount) ?? null;
      if (feeUsd === null) return unknown("transfer fee is not an exact micro-dollar value");
    }
    return ok({ providerRef, txHash, feeUsd });
  };
}
