/**
 * Lifecycle states of an outgoing transfer (a send to a Settle user or a withdrawal to an address).
 * - `send_unseen`: an unknown send with no chain evidence past the window (or a late refusal). The reserve is
 *   held and nothing is posted past it; only late chain evidence moves it on, to `sent`. Not terminal: watched.
 * - Terminal: `completed`, `failed` and `needs_review`. `needs_review` is absorbing: no ledger effect follows it.
 */
export const TRANSFER_STATES = [
  "reserved",
  "sending",
  "send_unknown",
  "send_unseen",
  "sent",
  "completed",
  "failed",
  "needs_review",
] as const;
export type TransferState = (typeof TRANSFER_STATES)[number];

export const TERMINAL_TRANSFER_STATES: readonly TransferState[] = ["completed", "failed", "needs_review"];
