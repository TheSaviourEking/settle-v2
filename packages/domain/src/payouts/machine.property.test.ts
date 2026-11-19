import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { PayoutState } from "@settle/contracts";
import { PROVIDER_PAYOUT_STATUSES } from "@settle/contracts";
import { transition, type PayoutEffect, type PayoutEvent } from "./machine.js";

function fold(events: PayoutEvent[]): { state: PayoutState; effects: PayoutEffect[] } {
  let state: PayoutState = "reserved";
  const effects: PayoutEffect[] = [];
  for (const e of events) {
    const r = transition(state, e);
    state = r.next;
    effects.push(...r.effects);
  }
  return { state, effects };
}

const count = (effects: PayoutEffect[], x: PayoutEffect): number => effects.filter((e) => e === x).length;
const ledgerSet = (effects: PayoutEffect[]): PayoutEffect[] =>
  [...new Set(effects.filter((e) => e === "post_release" || e === "post_sent" || e === "post_complete"))].sort();

const anyEvent: fc.Arbitrary<PayoutEvent> = fc.oneof(
  fc.record({
    t: fc.constant("initiated" as const),
    mode: fc.constantFrom("deposit_address" as const, "from_account" as const),
    driftOk: fc.boolean(),
  }),
  fc.constant({ t: "funding_started" } as PayoutEvent),
  fc.record({ t: fc.constant("transfer" as const), result: fc.constantFrom("ok" as const, "rejected" as const, "unknown" as const) }),
  fc.constant({ t: "funding_stale" } as PayoutEvent),
  fc
    .tuple(
      fc.constantFrom(...PROVIDER_PAYOUT_STATUSES),
      fc.option(fc.boolean(), { nil: undefined }),
      fc.option(fc.boolean(), { nil: undefined }),
    )
    .map(([status, seen, closed]): PayoutEvent => ({
      t: "status",
      status,
      ...(seen === undefined ? {} : { depositSeenOnChain: seen }),
      ...(closed === undefined ? {} : { windowClosed: closed }),
    })),
  fc.record({ t: fc.constant("refund_observed" as const), full: fc.boolean() }),
  fc.constant({ t: "paused" } as PayoutEvent),
  fc.constant({ t: "initiate_rejected" } as PayoutEvent),
  fc.constant({ t: "initiate_review" } as PayoutEvent),
  fc.constant({ t: "late_transfer_seen" } as PayoutEvent),
);

describe("payout machine properties", () => {
  it("at most one of post_release, post_sent, post_complete is ever emitted, across any event sequence", () => {
    fc.assert(
      fc.property(fc.array(anyEvent, { maxLength: 40 }), (events) => {
        const { state, effects } = fold(events);
        const posting = effects.filter((e) => e === "post_release" || e === "post_sent" || e === "post_complete");
        expect(posting.length).toBeLessThanOrEqual(1);
        expect(count(effects, "post_release") + count(effects, "post_sent") + count(effects, "post_complete")).toBeLessThanOrEqual(1);
        if (count(effects, "post_release") > 0) {
          expect(count(effects, "post_sent")).toBe(0);
          expect(count(effects, "post_complete")).toBe(0);
        }
        if (state === "completed") expect(count(effects, "post_complete")).toBe(1);
        if (state === "failed") expect(count(effects, "post_release")).toBe(1);
        // Back through `returning`: either the reserve was sent, or it was released and the money left late.
        if (state === "returning" || state === "returned") {
          const late = count(effects, "post_release") === 1 && count(effects, "post_late_sent") === 1;
          expect(count(effects, "post_sent") === 1 || late).toBe(true);
        }
        // needs_review holds whatever was posted: nothing (the reserve is still held) or exactly one consuming entry.
        if (state === "needs_review") expect(posting.length).toBeLessThanOrEqual(1);
      }),
      { numRuns: 200 },
    );
  });

  it("post_late_sent only ever follows post_release, at most once, and never with post_sent or post_complete", () => {
    fc.assert(
      fc.property(fc.array(anyEvent, { maxLength: 40 }), (events) => {
        const { effects } = fold(events);
        expect(count(effects, "post_late_sent")).toBeLessThanOrEqual(1);
        const late = effects.indexOf("post_late_sent");
        if (late >= 0) {
          const release = effects.indexOf("post_release");
          expect(release).toBeGreaterThanOrEqual(0);
          expect(release).toBeLessThan(late);
          expect(count(effects, "post_sent")).toBe(0);
          expect(count(effects, "post_complete")).toBe(0);
          expect(effects[late + 1]).toBe("flag_review");
        }
      }),
      { numRuns: 500 },
    );
  });

  it("a release followed by a late transfer is reachable (the generator covers it)", () => {
    const { state, effects } = fold([
      { t: "initiated", mode: "deposit_address", driftOk: true },
      { t: "funding_started" },
      { t: "transfer", result: "unknown" },
      { t: "status", status: "awaiting_deposit", depositSeenOnChain: false, windowClosed: true },
      { t: "late_transfer_seen" },
      { t: "late_transfer_seen" },
      { t: "refund_observed", full: true },
    ]);
    expect(state).toBe("returned");
    expect(effects).toEqual(["enqueue_fund", "post_release", "notify_returned", "post_late_sent", "flag_review", "notify_returned"]);
  });

  // Lifecycle events keep their relative order; provider-status events interleave freely anywhere after
  // `initiated` (before, between and after funding_started/transfer), may mix success and failure statuses,
  // and are duplicated at random. Failure statuses carry chain evidence (depositSeenOnChain: true).
  const lifecycles: PayoutEvent[][] = [
    [{ t: "initiated", mode: "from_account", driftOk: true }],
    [{ t: "initiated", mode: "deposit_address", driftOk: true }, { t: "funding_started" }, { t: "transfer", result: "ok" }],
    [{ t: "initiated", mode: "deposit_address", driftOk: true }, { t: "funding_started" }, { t: "transfer", result: "unknown" }],
    [{ t: "initiated", mode: "deposit_address", driftOk: true }, { t: "funding_started" }, { t: "funding_stale" }],
  ];
  const statusEvent = (status: (typeof PROVIDER_PAYOUT_STATUSES)[number]): PayoutEvent =>
    status === "failed" || status === "reversed" || status === "blocked"
      ? { t: "status", status, depositSeenOnChain: true }
      : { t: "status", status };
  const statusPool = PROVIDER_PAYOUT_STATUSES.filter((s) => s !== "awaiting_deposit");

  /** Interleave `statuses` into `lifecycle` (keeping lifecycle order), after the first event, using `slots`. */
  function interleave(lifecycle: PayoutEvent[], statuses: PayoutEvent[], slots: number[]): PayoutEvent[] {
    const out = [...lifecycle];
    statuses.forEach((e, i) => {
      out.splice(1 + ((slots[i % slots.length] ?? 0) % out.length), 0, e); // anywhere after `initiated`
    });
    return out;
  }

  const history = fc.record({
    lifecycle: fc.constantFrom(...lifecycles),
    statuses: fc.array(fc.constantFrom(...statusPool).map(statusEvent), { minLength: 1, maxLength: 5 }),
    slotsA: fc.array(fc.nat(), { minLength: 8, maxLength: 8 }),
    slotsB: fc.array(fc.nat(), { minLength: 8, maxLength: 8 }),
    order: fc.array(fc.nat(), { minLength: 8, maxLength: 8 }),
    dupes: fc.array(fc.nat({ max: 30 }), { maxLength: 6 }),
  });

  it("any order or duplication of the same provider history reaches the same terminal state and the same set of ledger effects", () => {
    fc.assert(
      fc.property(history, (h) => {
        const baseline = fold(interleave(h.lifecycle, h.statuses, h.slotsA));

        const shuffled = h.statuses
          .map((e, i) => ({ e, k: (h.order[i % h.order.length] ?? 0) * 100 + i }))
          .sort((a, b) => a.k - b.k)
          .map((x) => x.e);
        const other = interleave(h.lifecycle, shuffled, h.slotsB);
        for (const d of h.dupes) {
          const copy = other[d % other.length];
          if (copy && copy.t === "status") other.splice(1 + (d % other.length), 0, copy);
        }
        const result = fold(other);

        expect(result.state).toBe(baseline.state);
        expect(ledgerSet(result.effects).length).toBeLessThanOrEqual(1);
        const kinds = new Set(h.statuses.map((e) => (e.t === "status" ? e.status : "")));
        const conflicting = kinds.has("completed") && ["failed", "reversed", "blocked"].some((k) => kinds.has(k as never));
        // Which consuming effect is posted legitimately depends on which side arrived first in a conflicting
        // history (post_complete if completed was seen first, post_sent otherwise); both end in needs_review.
        if (!conflicting) expect(ledgerSet(result.effects)).toEqual(ledgerSet(baseline.effects));
        else expect(result.state).toBe("needs_review");
      }),
      { numRuns: 200 },
    );
  });
});
