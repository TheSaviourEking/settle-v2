import { usd, type Usd } from "@settle/contracts";

export type WalletVariance = { direction: "none" | "shortfall" | "surplus"; amount: Usd };

/**
 * D3: compare the ledger balance of a wallet to what the chain holds.
 * Chain above ledger is a surplus. A ledger above chain is a shortfall only beyond the in-flight allowance.
 */
export function walletVariance(i: { ledger: Usd; chain: Usd; inFlightMax: Usd }): WalletVariance {
  const d = i.ledger - i.chain;
  if (d < 0n) return { direction: "surplus", amount: usd(-d) };
  if (d > i.inFlightMax) return { direction: "shortfall", amount: usd(d - i.inFlightMax) };
  return { direction: "none", amount: usd(0n) };
}

export type ReconKind =
  | "wallet_shortfall"
  | "wallet_surplus"
  | "fee_wallet"
  | "negative_balance"
  | "reserve_mismatch"
  | "payout_mismatch"
  | "stuck_payout"
  | "stuck_transfer"
  | "unsupported_asset";

export type ReconSeverity = "critical" | "warn" | "info";

/**
 * D4: severity of a finding. `amount` is USD micro-units, except for `unsupported_asset`
 * where it is raw token units and the severity is fixed at `warn`.
 */
export function reconSeverity(kind: ReconKind, amount: Usd, infoBelow: Usd): ReconSeverity {
  switch (kind) {
    case "negative_balance":
    case "reserve_mismatch":
    case "payout_mismatch":
      return "critical";
    case "wallet_shortfall":
      return amount >= infoBelow ? "critical" : "info";
    case "unsupported_asset":
      return "warn";
    default:
      return amount >= infoBelow ? "warn" : "info";
  }
}

/**
 * D4: a case opens only when a non-none direction repeats across two consecutive readings of the subject.
 * `prev` is the most recent earlier run that read the subject; runs that did not read it are skipped by the caller.
 */
export function opensCase(prev: { direction: string } | null, cur: { direction: string }): boolean {
  return cur.direction !== "none" && prev?.direction === cur.direction;
}

const WAT_OFFSET_MS = 60 * 60 * 1000; // Africa/Lagos is UTC+1 year-round.
const pad2 = (n: number): string => n.toString().padStart(2, "0");

/** `REC-{MMDD}-{HHmm}` in Lagos time for a run that started at `startedAt`. */
export function reconRunLabel(startedAt: Date): string {
  const w = new Date(startedAt.getTime() + WAT_OFFSET_MS);
  return `REC-${pad2(w.getUTCMonth() + 1)}${pad2(w.getUTCDate())}-${pad2(w.getUTCHours())}${pad2(w.getUTCMinutes())}`;
}
