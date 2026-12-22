export type AccountKind =
  | "user_available"
  | "user_reserved"
  | "holder"
  | "settle_fees"
  | "settle_network_costs"
  | "settle_fee_wallet"
  | "settle_asset_conversion"
  | "settle_suspense"
  | "settle_losses"
  | "external";

export type NormalSide = "debit" | "credit";

/** Positive is a debit, negative a credit. Currency is implied USD in Phase 1. */
export type Posting = { accountKey: string; amount: bigint };

export type JournalKind =
  | "deposit"
  | "adjustment"
  | "opening_balance"
  | "payout_reserve"
  | "payout_release"
  | "payout_sent"
  | "payout_late_sent"
  | "payout_complete"
  | "network_cost"
  | "transfer_reserve"
  | "transfer_release"
  | "transfer_sent"
  | "transfer_complete";

export type JournalDraft = {
  kind: JournalKind;
  idempotencyKey: string;
  postings: Posting[];
  cause: Record<string, string>;
};
