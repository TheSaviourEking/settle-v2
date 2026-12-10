import { ok, rejected, unknown, type Outcome } from "@settle/contracts";

/** Adapter-owned text per code. Provider message text never crosses the port. */
const DEFAULT = "provider declined the request";
const MESSAGES: Record<string, string> = {
  PROVIDER_REJECTED: DEFAULT,
  PAYOUT_NOT_FOUND: "no payment with this reference",
  PAYOUT_DECLINED: "provider declined the payout",
  TRANSFER_REFUSED: "provider refused the transfer",
  FEE_UNAVAILABLE: "network fee is not available for this amount",
};

/** Re-issues a provider failure with a fixed message; `ok` passes through untouched. */
export function ownText<T>(o: Outcome<T>, rejectedMessage?: string): Outcome<T> {
  if (o.kind === "ok") return ok(o.value);
  if (o.kind === "unknown") return unknown("provider unavailable");
  return rejected(o.code, rejectedMessage ?? MESSAGES[o.code] ?? DEFAULT);
}
