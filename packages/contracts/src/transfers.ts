/**
 * Lifecycle states of an outgoing transfer (a send to a Settle user or a withdrawal to an address).
 * Terminal: completed, failed, needs_review (which late chain evidence can still resolve to sent).
 */
export const TRANSFER_STATES = ["reserved", "sending", "send_unknown", "sent", "completed", "failed", "needs_review"] as const;
export type TransferState = (typeof TRANSFER_STATES)[number];

export const TERMINAL_TRANSFER_STATES: readonly TransferState[] = ["completed", "failed", "needs_review"];
