import type { TransferState, Usd } from "@settle/contracts";

export type { TransferState } from "@settle/contracts";

export type TransferEvent =
  /** A confirm-time check failed before the job started: nothing was sent. */
  | { t: "precheck_failed"; reason: string }
  /** The job committed `reserved → sending` (and the chain head) before calling the wallet. */
  | { t: "sending_started"; fromBlock: bigint }
  /** The wallet accepted the transfer. A null hash proves nothing, so it is treated as unknown. */
  | { t: "transfer_ok"; txHash: string | null }
  /** The wallet definitively refused: under ADR 0004 nothing can have moved. */
  | { t: "transfer_rejected"; code: string }
  | { t: "transfer_unknown" }
  /** The sweep found the transfer in `sending` past `sendStaleSeconds`. */
  | { t: "stale" }
  /** D5 evidence: a confirmed transfer of exactly the amount, from the sender's address to the destination. */
  | { t: "chain_seen"; txHash: string }
  /** D5: no evidence by `created_at + sendResolveSeconds`, with the scan at head. */
  | { t: "chain_absent_past_window" }
  /** D2: the actual network fee, measured from the sent transaction. */
  | { t: "fee_measured"; feeUsd: Usd }
  /** The sent transaction does not carry the principal. */
  | { t: "principal_missing" };

/**
 * Data-only instructions for the worker. The machine never performs I/O.
 * - `post_release` returns the whole reserve: only from `reserved` or `sending`, before any wallet call can have
 *   moved money, so it never follows `post_sent` (and nothing posts after it).
 * - `post_sent` moves the principal out: from `sending`, `send_unknown` or `send_unseen` only.
 * - `post_complete` settles the buffer: from `sent` only, so it always follows `post_sent`.
 * - No ledger effect ever follows `needs_review`.
 */
export type TransferEffect = "post_release" | "post_sent" | "post_complete" | "flag_review";

export type TransferTransition = { next: TransferState; effects: TransferEffect[] };

/**
 * The caller must not apply the event: nothing is written, and the job must not call the wallet. Returned only for
 * the job-local commands (`sending_started`, `precheck_failed`) outside `reserved`, which means a second or stale
 * job run (optimistic-lock style misuse). A repeated `precheck_failed` in `failed` is ignored instead.
 */
export type TransferConflict = { conflict: true };

const stay = (state: TransferState): TransferTransition => ({ next: state, effects: [] });
const to = (next: TransferState, ...effects: TransferEffect[]): TransferTransition => ({ next, effects });
/** A contradiction: a person decides. `needs_review` is absorbing, so nothing is ever posted after it. */
const review = (): TransferTransition => to("needs_review", "flag_review");
/** D5: no evidence (or a late refusal) after Unknown. The reserve stays held; only chain evidence moves it on. */
const unseen = (): TransferTransition => to("send_unseen", "flag_review");
const CONFLICT: TransferConflict = { conflict: true };

type Observation = Exclude<TransferEvent, { t: "sending_started" | "precheck_failed" | "chain_absent_past_window" }>;

/**
 * Repeats (events already reflected by the state) are ignored. An event that contradicts the state goes to
 * `needs_review` with `flag_review`, never a release. Only `reserved` and `sending` can release.
 */
export function transition(state: TransferState, e: TransferEvent): TransferTransition | TransferConflict {
  if (e.t === "sending_started") return state === "reserved" ? to("sending") : CONFLICT;
  if (e.t === "precheck_failed") {
    if (state === "reserved") return to("failed", "post_release");
    return state === "failed" ? stay(state) : CONFLICT;
  }
  // Absence is weaker evidence than presence and is meaningful only for an unknown send (D5): it never overrides
  // a state that already knows more, and never releases (the provider could still execute).
  if (e.t === "chain_absent_past_window") return state === "send_unknown" ? unseen() : stay(state);
  return observe(state, e);
}

function observe(state: TransferState, e: Observation): TransferTransition {
  switch (state) {
    case "reserved":
      // The wallet is called only after `sending` is committed (D4): any answer or chain fact contradicts.
      switch (e.t) {
        case "transfer_ok":
        case "transfer_rejected":
        case "transfer_unknown":
        case "stale":
        case "chain_seen":
        case "fee_measured":
        case "principal_missing":
          return review();
      }
      break;
    case "sending":
      switch (e.t) {
        case "transfer_ok":
          return e.txHash === null ? to("send_unknown") : to("sent", "post_sent");
        case "transfer_rejected":
          return to("failed", "post_release");
        case "transfer_unknown":
        case "stale":
          return to("send_unknown");
        case "chain_seen": // chain evidence can beat the wallet's answer
          return to("sent", "post_sent");
        case "fee_measured":
        case "principal_missing":
          return review(); // both presuppose a sent transaction
      }
      break;
    case "send_unknown":
      switch (e.t) {
        case "transfer_ok": // resolved from the chain alone (D5): a late answer proves nothing
        case "transfer_unknown":
        case "stale":
          return stay(state);
        case "transfer_rejected": // a late refusal after Unknown is not believed
          return unseen();
        case "chain_seen":
          return to("sent", "post_sent");
        case "fee_measured":
        case "principal_missing":
          return review();
      }
      break;
    case "send_unseen":
      // The poll keeps looking for late evidence (D5); this is the only review state that can reach `sent`.
      switch (e.t) {
        case "transfer_unknown":
        case "stale":
        case "transfer_rejected":
          return stay(state);
        case "chain_seen":
          return to("sent", "post_sent");
        case "transfer_ok":
        case "fee_measured":
        case "principal_missing":
          return review();
      }
      break;
    case "sent":
      switch (e.t) {
        case "transfer_ok":
        case "transfer_unknown":
        case "stale":
        case "chain_seen":
          return stay(state);
        case "transfer_rejected":
        case "principal_missing":
          return review();
        case "fee_measured":
          return to("completed", "post_complete");
      }
      break;
    case "completed":
      return e.t === "transfer_rejected" || e.t === "principal_missing" ? review() : stay(state);
    case "failed":
      // The reserve was released: money seen leaving afterwards is a contradiction, and review never posts.
      return e.t === "transfer_ok" || e.t === "chain_seen" || e.t === "fee_measured" ? review() : stay(state);
    case "needs_review":
      // Absorbing. Money evidence alerts the person again; nothing moves and nothing posts.
      return e.t === "transfer_ok" || e.t === "chain_seen" || e.t === "fee_measured" ? to(state, "flag_review") : stay(state);
    default: {
      const unreachable: never = state;
      return stay(unreachable);
    }
  }
  const unreachable: never = e;
  return stay(unreachable);
}
