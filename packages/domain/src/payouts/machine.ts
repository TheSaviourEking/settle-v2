import type { PayoutState, ProviderPayoutStatus } from "@settle/contracts";

export type PayoutEvent =
  | { t: "initiated"; mode: "deposit_address" | "from_account"; driftOk: boolean }
  | { t: "funding_started" }
  | { t: "transfer"; result: "ok" | "rejected" | "unknown" }
  | { t: "funding_stale" }
  | { t: "status"; status: ProviderPayoutStatus; depositSeenOnChain?: boolean; windowClosed?: boolean }
  | { t: "refund_observed"; full: boolean }
  | { t: "paused" }
  /** The provider definitively refused to create the payout: nothing can have been sent. */
  | { t: "initiate_rejected" }
  /**
   * Initiation can neither safely continue nor be undone automatically (it never got a definitive answer,
   * or money may already be moving on terms we did not quote): a person decides; the reserve stays held.
   */
  | { t: "initiate_review" }
  /**
   * A confirmed transfer of the full deposit reached the deposit address after the payout failed and its
   * reserve was released (funding looked unseen when the window closed): the money left after all.
   */
  | { t: "late_transfer_seen" };

/**
 * Data-only instructions for the worker. The machine never performs I/O.
 * post_release, post_sent and post_complete each consume the reserve: at most one is ever emitted per payout.
 * post_late_sent takes back from available what a release returned, once the money is seen to have left
 * anyway: it only ever follows post_release.
 */
export type PayoutEffect =
  | "post_release"
  | "post_late_sent"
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

/**
 * Status seen before the payout is known to be funded (initiated, funding): a progress status means the deposit
 * landed, so money left; a failure status counts only with chain evidence. Never releases here.
 */
function fromPreFunded(state: PayoutState, e: StatusEvent): PayoutTransition {
  if (e.status === "processing" || e.status === "scheduled" || e.status === "completed") {
    return applyProviderStatus("funded", e);
  }
  if (isFailure(e.status) && e.depositSeenOnChain === true) return applyProviderStatus("funded", e);
  return stay(state);
}

const review = (): PayoutTransition => to("needs_review", "flag_review");

export function transition(state: PayoutState, e: PayoutEvent): PayoutTransition {
  switch (state) {
    case "reserved":
      if (e.t === "initiated") {
        if (!e.driftOk) return to("failed", "post_release", "notify_returned");
        return e.mode === "deposit_address" ? to("initiated", "enqueue_fund") : to("funded");
      }
      if (e.t === "initiate_rejected") return to("failed", "post_release", "notify_returned");
      if (e.t === "initiate_review") return review();
      return stay(state);
    case "initiated":
      if (e.t === "funding_started") return to("funding");
      if (e.t === "status") {
        const pre = fromPreFunded(state, e);
        if (pre.next !== state) return pre;
        // A never-funded payout whose provider side failed without chain evidence releases the reserve.
        if (isFailure(e.status)) return to("failed", "post_release", "notify_returned");
      }
      return stay(state);
    case "funding":
      if (e.t === "transfer") {
        if (e.result === "ok") return to("funded");
        if (e.result === "rejected") return to("failed", "post_release", "notify_returned");
        return to("funding_unknown");
      }
      if (e.t === "funding_stale") return to("funding_unknown");
      if (e.t === "status") return fromPreFunded(state, e); // never releases from funding
      return stay(state);
    case "funding_unknown":
      return e.t === "status" ? fromFundingUnknown(e) : stay(state);
    case "funded":
    case "processing":
      // Defense in depth: a late rejected transfer contradicts money the provider already holds.
      if (e.t === "transfer" && e.result === "rejected") return review();
      return e.t === "status" ? applyProviderStatus(state, e) : stay(state);
    case "returning":
      if (e.t === "refund_observed") return e.full ? to("returned", "notify_returned") : review();
      if (e.t === "status" && e.status === "completed") return review();
      return stay(state);
    case "completed":
      if (e.t === "status" && (e.status === "reversed" || e.status === "failed" || e.status === "blocked")) return review();
      return stay(state);
    case "failed":
      // Defense in depth: money left after the reserve was released. No consuming effect: a person decides.
      if (e.t === "transfer" && e.result === "ok") return review();
      // Every path into failed released the reserve; the late money comes back as a refund like any other.
      if (e.t === "late_transfer_seen") return to("returning", "post_late_sent", "flag_review");
      if (e.t === "status" && (e.status === "processing" || e.status === "scheduled" || e.status === "completed")) {
        return review();
      }
      return stay(state);
    case "returned":
      if (e.t === "status" && e.status === "completed") return review();
      return stay(state);
    case "needs_review":
      return stay(state);
    default: {
      const unreachable: never = state;
      return stay(unreachable);
    }
  }
}
