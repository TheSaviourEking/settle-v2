import { describe, expect, it } from "vitest";
import type { PayoutState } from "@settle/contracts";
import { transition, type PayoutEvent } from "./machine.js";

const st = (status: Extract<PayoutEvent, { t: "status" }>["status"], rest: object = {}): PayoutEvent => ({
  t: "status",
  status,
  ...rest,
});

describe("payout transition table", () => {
  it("reserved + initiated with driftOk false -> failed (release, notify_returned)", () => {
    expect(transition("reserved", { t: "initiated", mode: "deposit_address", driftOk: false })).toEqual({
      next: "failed",
      effects: ["post_release", "notify_returned"],
    });
  });
  it("reserved + initiated deposit_address -> initiated (enqueue_fund)", () => {
    expect(transition("reserved", { t: "initiated", mode: "deposit_address", driftOk: true })).toEqual({
      next: "initiated",
      effects: ["enqueue_fund"],
    });
  });
  it("reserved + initiated from_account -> funded", () => {
    expect(transition("reserved", { t: "initiated", mode: "from_account", driftOk: true })).toEqual({
      next: "funded",
      effects: [],
    });
  });
  it("initiated + funding_started -> funding", () => {
    expect(transition("initiated", { t: "funding_started" })).toEqual({ next: "funding", effects: [] });
  });
  it("funding + transfer ok -> funded", () => {
    expect(transition("funding", { t: "transfer", result: "ok" })).toEqual({ next: "funded", effects: [] });
  });
  it("funding + transfer rejected -> failed (release, notify_returned)", () => {
    expect(transition("funding", { t: "transfer", result: "rejected" })).toEqual({
      next: "failed",
      effects: ["post_release", "notify_returned"],
    });
  });
  it("funding + transfer unknown -> funding_unknown", () => {
    expect(transition("funding", { t: "transfer", result: "unknown" })).toEqual({ next: "funding_unknown", effects: [] });
  });
  it("funding + funding_stale -> funding_unknown", () => {
    expect(transition("funding", { t: "funding_stale" })).toEqual({ next: "funding_unknown", effects: [] });
  });

  it("funding_unknown with a chain transfer resolves to funded", () => {
    expect(transition("funding_unknown", st("awaiting_deposit", { depositSeenOnChain: true }))).toEqual({
      next: "funded",
      effects: [],
    });
  });
  it("funding_unknown + awaiting_deposit, window closed, no deposit on chain -> failed (release, notify_returned)", () => {
    expect(
      transition("funding_unknown", st("awaiting_deposit", { depositSeenOnChain: false, windowClosed: true })),
    ).toEqual({ next: "failed", effects: ["post_release", "notify_returned"] });
  });
  it("funding_unknown + awaiting_deposit with the window still open stays put", () => {
    expect(
      transition("funding_unknown", st("awaiting_deposit", { depositSeenOnChain: false, windowClosed: false })),
    ).toEqual({ next: "funding_unknown", effects: [] });
    expect(transition("funding_unknown", st("awaiting_deposit"))).toEqual({ next: "funding_unknown", effects: [] });
  });
  it("funding_unknown + processing -> funded then re-applied -> processing", () => {
    expect(transition("funding_unknown", st("processing"))).toEqual({ next: "processing", effects: [] });
    expect(transition("funding_unknown", st("scheduled"))).toEqual({ next: "processing", effects: [] });
  });
  it("funding_unknown + completed -> funded then re-applied -> completed (post_complete, notify_done)", () => {
    expect(transition("funding_unknown", st("completed"))).toEqual({
      next: "completed",
      effects: ["post_complete", "notify_done"],
    });
  });

  it("funding_unknown + provider failure with the deposit seen on chain -> funded, re-applied -> returning (post_sent)", () => {
    for (const status of ["failed", "reversed", "blocked"] as const) {
      expect(transition("funding_unknown", st(status, { depositSeenOnChain: true }))).toEqual({
        next: "returning",
        effects: ["post_sent"],
      });
    }
  });
  it("funding_unknown + provider failure with no deposit on chain and window closed -> failed (release, notify_returned)", () => {
    for (const status of ["failed", "reversed", "blocked"] as const) {
      expect(transition("funding_unknown", st(status, { depositSeenOnChain: false, windowClosed: true }))).toEqual({
        next: "failed",
        effects: ["post_release", "notify_returned"],
      });
    }
  });
  it("funding_unknown + provider failure with no deposit on chain and window open -> no change", () => {
    for (const status of ["failed", "reversed", "blocked"] as const) {
      expect(transition("funding_unknown", st(status, { depositSeenOnChain: false, windowClosed: false }))).toEqual({
        next: "funding_unknown",
        effects: [],
      });
    }
  });

  it.each<PayoutState>(["funded", "processing"])("%s + status processing or scheduled -> processing", (s) => {
    expect(transition(s, st("processing"))).toEqual({ next: "processing", effects: [] });
    expect(transition(s, st("scheduled"))).toEqual({ next: "processing", effects: [] });
  });
  it.each<PayoutState>(["funded", "processing"])("%s + status completed -> completed (post_complete, notify_done)", (s) => {
    expect(transition(s, st("completed"))).toEqual({ next: "completed", effects: ["post_complete", "notify_done"] });
  });
  it.each<PayoutState>(["funded", "processing"])("%s + status failed, reversed or blocked -> returning (post_sent)", (s) => {
    for (const status of ["failed", "reversed", "blocked"] as const) {
      expect(transition(s, st(status))).toEqual({ next: "returning", effects: ["post_sent"] });
    }
  });
  it("returning + refund_observed full -> returned (notify_returned)", () => {
    expect(transition("returning", { t: "refund_observed", full: true })).toEqual({
      next: "returned",
      effects: ["notify_returned"],
    });
  });
  it("returning + refund_observed not full -> needs_review (flag_review)", () => {
    expect(transition("returning", { t: "refund_observed", full: false })).toEqual({
      next: "needs_review",
      effects: ["flag_review"],
    });
  });
  it("completed + status reversed -> needs_review (flag_review)", () => {
    expect(transition("completed", st("reversed"))).toEqual({ next: "needs_review", effects: ["flag_review"] });
  });
  it("initiated + provider failed (expired deposit, never funded) -> failed (release, notify_returned)", () => {
    expect(transition("initiated", st("failed"))).toEqual({ next: "failed", effects: ["post_release", "notify_returned"] });
  });

  it("initiated + reversed releases the reserve", () => {
    expect(transition("initiated", st("reversed"))).toEqual({ next: "failed", effects: ["post_release", "notify_returned"] });
  });
  it("initiated + blocked releases the reserve", () => {
    expect(transition("initiated", st("blocked"))).toEqual({ next: "failed", effects: ["post_release", "notify_returned"] });
  });

  it("returning + status completed -> needs_review (flag_review, no consuming effect)", () => {
    expect(transition("returning", st("completed"))).toEqual({ next: "needs_review", effects: ["flag_review"] });
  });
  it("funding + processing, scheduled or completed -> funded, then re-applied", () => {
    expect(transition("funding", st("processing"))).toEqual({ next: "processing", effects: [] });
    expect(transition("funding", st("scheduled"))).toEqual({ next: "processing", effects: [] });
    expect(transition("funding", st("completed"))).toEqual({ next: "completed", effects: ["post_complete", "notify_done"] });
  });
  it("funding + provider failure with the deposit seen on chain -> funded, re-applied -> returning (post_sent)", () => {
    for (const status of ["failed", "reversed", "blocked"] as const) {
      expect(transition("funding", st(status, { depositSeenOnChain: true }))).toEqual({
        next: "returning",
        effects: ["post_sent"],
      });
    }
  });
  it("funding never releases: failure without chain evidence and awaiting_deposit change nothing", () => {
    for (const status of ["failed", "reversed", "blocked"] as const) {
      expect(transition("funding", st(status))).toEqual({ next: "funding", effects: [] });
      expect(transition("funding", st(status, { depositSeenOnChain: false, windowClosed: true }))).toEqual({
        next: "funding",
        effects: [],
      });
    }
    expect(transition("funding", st("awaiting_deposit", { depositSeenOnChain: true }))).toEqual({
      next: "funding",
      effects: [],
    });
  });
  it("a transfer event after the payout moved on is a no-op, except where it contradicts the state", () => {
    for (const s of ["funded", "processing", "returning", "completed", "returned", "failed"] as const) {
      for (const result of ["ok", "rejected", "unknown"] as const) {
        const contradicts = (s === "failed" && result === "ok") || ((s === "funded" || s === "processing") && result === "rejected");
        if (contradicts) continue;
        expect(transition(s, { t: "transfer", result })).toEqual({ next: s, effects: [] });
      }
    }
  });
  it("failed + transfer ok -> needs_review (flag_review): money left after the reserve was released", () => {
    expect(transition("failed", { t: "transfer", result: "ok" })).toEqual({ next: "needs_review", effects: ["flag_review"] });
  });
  it("funded or processing + transfer rejected -> needs_review (flag_review): the provider saw money the wallet says never left", () => {
    for (const s of ["funded", "processing"] as const) {
      expect(transition(s, { t: "transfer", result: "rejected" })).toEqual({ next: "needs_review", effects: ["flag_review"] });
    }
  });
  it("reserved + initiate_rejected -> failed (release, notify_returned); a no-op anywhere else", () => {
    expect(transition("reserved", { t: "initiate_rejected" })).toEqual({ next: "failed", effects: ["post_release", "notify_returned"] });
    for (const s of ["initiated", "funding", "funding_unknown", "funded", "failed", "needs_review"] as const) {
      expect(transition(s, { t: "initiate_rejected" })).toEqual({ next: s, effects: [] });
    }
  });
  it("reserved + initiate_review -> needs_review (flag_review, the reserve stays held); a no-op anywhere else", () => {
    expect(transition("reserved", { t: "initiate_review" })).toEqual({ next: "needs_review", effects: ["flag_review"] });
    for (const s of ["initiated", "funding", "funding_unknown", "funded", "failed"] as const) {
      expect(transition(s, { t: "initiate_review" })).toEqual({ next: s, effects: [] });
    }
  });
  it("failed + processing, scheduled or completed -> needs_review (flag_review)", () => {
    for (const status of ["processing", "scheduled", "completed"] as const) {
      expect(transition("failed", st(status))).toEqual({ next: "needs_review", effects: ["flag_review"] });
    }
  });
  it("failed + other events stay no-ops", () => {
    expect(transition("failed", st("failed"))).toEqual({ next: "failed", effects: [] });
    expect(transition("failed", st("awaiting_deposit"))).toEqual({ next: "failed", effects: [] });
    expect(transition("failed", { t: "refund_observed", full: true })).toEqual({ next: "failed", effects: [] });
  });
  it("initiated + failure status with the deposit seen on chain -> funded, re-applied -> returning (post_sent)", () => {
    for (const status of ["failed", "reversed", "blocked"] as const) {
      expect(transition("initiated", st(status, { depositSeenOnChain: true }))).toEqual({
        next: "returning",
        effects: ["post_sent"],
      });
    }
  });
  it("initiated + processing, scheduled or completed -> funded, then re-applied", () => {
    expect(transition("initiated", st("processing"))).toEqual({ next: "processing", effects: [] });
    expect(transition("initiated", st("completed"))).toEqual({ next: "completed", effects: ["post_complete", "notify_done"] });
  });
  it("completed + failed or blocked -> needs_review (flag_review); returned + completed -> needs_review", () => {
    expect(transition("completed", st("failed"))).toEqual({ next: "needs_review", effects: ["flag_review"] });
    expect(transition("completed", st("blocked"))).toEqual({ next: "needs_review", effects: ["flag_review"] });
    expect(transition("returned", st("completed"))).toEqual({ next: "needs_review", effects: ["flag_review"] });
  });

  it("failed + late_transfer_seen -> returning (post_late_sent, flag_review): the money left after the release", () => {
    expect(transition("failed", { t: "late_transfer_seen" })).toEqual({ next: "returning", effects: ["post_late_sent", "flag_review"] });
  });
  it("late_transfer_seen is a no-op in every state but failed", () => {
    const others: PayoutState[] = ["reserved", "initiated", "funding", "funding_unknown", "funded", "processing", "completed", "returning", "returned", "needs_review"];
    for (const s of others) expect(transition(s, { t: "late_transfer_seen" })).toEqual({ next: s, effects: [] });
  });

  it("anything not listed is a no-op, including the paused marker and absorbing states", () => {
    expect(transition("returned", { t: "refund_observed", full: true })).toEqual({ next: "returned", effects: [] });
    expect(transition("needs_review", st("completed"))).toEqual({ next: "needs_review", effects: [] });
    expect(transition("needs_review", { t: "refund_observed", full: true })).toEqual({ next: "needs_review", effects: [] });
    expect(transition("funded", { t: "paused" })).toEqual({ next: "funded", effects: [] });
    expect(transition("completed", st("processing"))).toEqual({ next: "completed", effects: [] });
    expect(transition("reserved", st("completed"))).toEqual({ next: "reserved", effects: [] });
  });
});
