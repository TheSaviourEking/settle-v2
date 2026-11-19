import type { PayoutState, ProviderPayoutStatus } from "@settle/contracts";

export type PayoutEvent =
  | { t: "initiated"; mode: "deposit_address" | "from_account"; driftOk: boolean }
  | { t: "funding_started" }
  | { t: "transfer"; result: "ok" | "rejected" | "unknown" }
  | { t: "funding_stale" }
  | { t: "status"; status: ProviderPayoutStatus; depositSeenOnChain?: boolean; windowClosed?: boolean }
  | { t: "refund_observed"; full: boolean }
  | { t: "paused" };

/**
 * Data-only instructions for the worker. The machine never performs I/O.
 * post_release, post_sent and post_complete each consume the reserve: at most one is ever emitted per payout.
 */
export type PayoutEffect =
  | "post_release"
  | "post_sent"
  | "post_complete"
  | "enqueue_fund"
  | "notify_done"
  | "notify_returned"
  | "flag_review";

export interface PayoutTransition {
  next: PayoutState;
  effects: PayoutEffect[];
}

type StatusEvent = Extract<PayoutEvent, { t: "status" }>;

const stay = (state: PayoutState): PayoutTransition => ({ next: state, effects: [] });
const to = (next: PayoutState, ...effects: PayoutEffect[]): PayoutTransition => ({ next, effects });
const isFailure = (s: ProviderPayoutStatus): boolean => s === "failed" || s === "reversed" || s === "blocked";

/** Provider status seen by a payout whose money is at the provider (funded or processing). */
function applyProviderStatus(state: PayoutState, e: StatusEvent): PayoutTransition {
  if (e.status === "processing" || e.status === "scheduled") return to("processing");
  if (e.status === "completed") return to("completed", "post_complete", "notify_done");
  if (isFailure(e.status)) return to("returning", "post_sent");
  return stay(state);
}

function fromFundingUnknown(e: StatusEvent): PayoutTransition {
  const reapply = (): PayoutTransition => {
    const again = applyProviderStatus("funded", e);
    return { next: again.next, effects: again.effects };
  };
  if (e.status === "awaiting_deposit") {
    if (e.depositSeenOnChain === true) return to("funded");
    if (e.depositSeenOnChain === false && e.windowClosed === true) return to("failed", "post_release", "notify_returned");
    return stay("funding_unknown");
  }
  if (isFailure(e.status)) {
    // An expired deposit can report failed though no money left: the chain decides.
    if (e.depositSeenOnChain === true) return reapply();
    if (e.depositSeenOnChain === false && e.windowClosed === true) return to("failed", "post_release", "notify_returned");
    return stay("funding_unknown");
  }
  return reapply();
}

export function transition(state: PayoutState, e: PayoutEvent): PayoutTransition {
  switch (state) {
    case "reserved":
      if (e.t === "initiated") {
        if (!e.driftOk) return to("failed", "post_release", "notify_returned");
        return e.mode === "deposit_address" ? to("initiated", "enqueue_fund") : to("funded");
      }
      return stay(state);
    case "initiated":
      if (e.t === "funding_started") return to("funding");
      if (e.t === "status" && e.status === "failed") return to("failed", "post_release", "notify_returned");
      return stay(state);
    case "funding":
      if (e.t === "transfer") {
        if (e.result === "ok") return to("funded");
        if (e.result === "rejected") return to("failed", "post_release", "notify_returned");
        return to("funding_unknown");
      }
      if (e.t === "funding_stale") return to("funding_unknown");
      return stay(state);
    case "funding_unknown":
      return e.t === "status" ? fromFundingUnknown(e) : stay(state);
    case "funded":
    case "processing":
      return e.t === "status" ? applyProviderStatus(state, e) : stay(state);
    case "returning":
      if (e.t === "refund_observed") return e.full ? to("returned", "notify_returned") : to("needs_review", "flag_review");
      return stay(state);
    case "completed":
      if (e.t === "status" && e.status === "reversed") return to("needs_review", "flag_review");
      return stay(state);
    default:
      return stay(state);
  }
}
