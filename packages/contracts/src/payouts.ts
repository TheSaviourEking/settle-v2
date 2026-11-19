/** Lifecycle states of a cash-out payout. Terminal: completed, failed, returned, needs_review. */
export const PAYOUT_STATES = [
  "reserved",
  "initiated",
  "funding",
  "funding_unknown",
  "funded",
  "processing",
  "completed",
  "failed",
  "returning",
  "returned",
  "needs_review",
] as const;
export type PayoutState = (typeof PAYOUT_STATES)[number];

export const TERMINAL_PAYOUT_STATES: readonly PayoutState[] = ["completed", "failed", "returned", "needs_review"];

export const PROVIDER_PAYOUT_STATUSES = [
  "awaiting_deposit",
  "processing",
  "scheduled",
  "completed",
  "failed",
  "reversed",
  "blocked",
] as const;
export type ProviderPayoutStatus = (typeof PROVIDER_PAYOUT_STATUSES)[number];
