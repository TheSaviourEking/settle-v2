export type AccountKind =
  | "user_available"
  | "user_reserved"
  | "holder"
  | "settle_fees"
  | "settle_network_costs"
  | "settle_asset_conversion"
  | "external";

export type NormalSide = "debit" | "credit";

/** Positive is a debit, negative a credit. Currency is implied USD in Phase 1. */
export type Posting = { accountKey: string; amount: bigint };

export type JournalDraft = {
  kind: "deposit" | "adjustment" | "opening_balance";
  idempotencyKey: string;
  postings: Posting[];
  cause: Record<string, string>;
};
