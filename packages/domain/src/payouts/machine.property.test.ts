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
);

describe("payout machine properties", () => {
  it("at most one of post_release, post_sent, post_complete is ever emitted, across any event sequence", () => {
    fc.assert(
      fc.property(fc.array(anyEvent, { maxLength: 40 }), (events) => {
        const { effects } = fold(events);
        const posting = effects.filter((e) => e === "post_release" || e === "post_sent" || e === "post_complete");
        expect(posting.length).toBeLessThanOrEqual(1);
        expect(count(effects, "post_release") + count(effects, "post_sent") + count(effects, "post_complete")).toBeLessThanOrEqual(1);
        if (count(effects, "post_release") > 0) {
          expect(count(effects, "post_sent")).toBe(0);
          expect(count(effects, "post_complete")).toBe(0);
        }
      }),
      { numRuns: 200 },
    );
  });

  // A "valid history" is a lifecycle prefix followed by consistent provider statuses: either a success
  // history (processing/scheduled/completed) or a failure history (processing/scheduled plus failures).
  const prefixes: { name: string; events: PayoutEvent[]; seen: boolean }[] = [
    { name: "from_account", events: [{ t: "initiated", mode: "from_account", driftOk: true }], seen: false },
    {
      name: "deposit transfer ok",
      events: [
        { t: "initiated", mode: "deposit_address", driftOk: true },
        { t: "funding_started" },
        { t: "transfer", result: "ok" },
      ],
      seen: false,
    },
    {
      name: "deposit transfer unknown",
      events: [
        { t: "initiated", mode: "deposit_address", driftOk: true },
        { t: "funding_started" },
        { t: "transfer", result: "unknown" },
      ],
      seen: true,
    },
  ];
  const history = fc.record({
    prefix: fc.constantFrom(...prefixes),
    success: fc.boolean(),
    noise: fc.array(fc.constantFrom("processing" as const, "scheduled" as const), { maxLength: 4 }),
    terminals: fc.array(fc.constantFrom("failed" as const, "reversed" as const, "blocked" as const), { minLength: 1, maxLength: 3 }),
    order: fc.array(fc.nat(), { minLength: 12, maxLength: 12 }),
    dupes: fc.array(fc.nat({ max: 20 }), { maxLength: 8 }),
  });

  it("any order or duplication of the same provider history reaches the same terminal state and the same set of ledger effects", () => {
    fc.assert(
      fc.property(history, (h) => {
        const mk = (status: (typeof PROVIDER_PAYOUT_STATUSES)[number]): PayoutEvent => ({
          t: "status",
          status,
          ...(h.prefix.seen ? { depositSeenOnChain: true } : {}),
        });
        const statuses = (h.success ? ["completed" as const, ...h.noise] : [...h.terminals, ...h.noise]).map(mk);
        const baseline = fold([...h.prefix.events, ...statuses]);

        // Shuffle (sort by random keys), then duplicate random events in place.
        const shuffled = statuses
          .map((e, i) => ({ e, k: (h.order[i % h.order.length] ?? 0) * 100 + i }))
          .sort((a, b) => a.k - b.k)
          .map((x) => x.e);
        const withDupes = [...shuffled];
        for (const d of h.dupes) {
          const copy = withDupes[d % withDupes.length];
          if (copy) withDupes.splice(d % (withDupes.length + 1), 0, copy);
        }
        const result = fold([...h.prefix.events, ...withDupes]);

        expect(result.state).toBe(baseline.state);
        expect(ledgerSet(result.effects)).toEqual(ledgerSet(baseline.effects));
        expect(result.state).toBe(h.success ? "completed" : "returning");
        expect(count(result.effects, "post_release")).toBe(0);
        expect(count(result.effects, "post_complete") + count(result.effects, "post_sent")).toBe(1);
      }),
      { numRuns: 200 },
    );
  });
});
