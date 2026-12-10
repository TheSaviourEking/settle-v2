import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { usd, type JournalDraft, type TransferState, type Usd } from "@settle/contracts";
import { holder, userAvailable, userReserved } from "../ledger/accounts.js";
import { transferCompleteEntry, transferReleaseEntry, transferReserveEntry, transferSentEntry } from "../ledger/transferEntries.js";
import { transition, type TransferEffect, type TransferEvent } from "./machine.js";

const HOLDER = holder("p", "acc", "USDC");
const USER = "u1";
const TRANSFER = "t1";
const START = usd(10n ** 12n); // the user's available balance before the reserve
const H = "0x" + "b".repeat(64);

type Params = { amount: Usd; buffer: Usd };

/**
 * An in-memory ledger that behaves like `LedgerRepo.post`: an idempotency key posts once; the same key with
 * the same postings is a no-op; the same key with different postings is an error.
 */
class IdempotencyConflict extends Error {}

class Ledger {
  readonly balances = new Map<string, bigint>();
  private readonly posted = new Map<string, string>();
  clone(): Ledger {
    const c = new Ledger();
    for (const [k, v] of this.balances) c.balances.set(k, v);
    for (const [k, v] of this.posted) c.posted.set(k, v);
    return c;
  }
  post(d: JournalDraft): void {
    const body = JSON.stringify(d.postings, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
    const prior = this.posted.get(d.idempotencyKey);
    if (prior !== undefined) {
      if (prior !== body) throw new IdempotencyConflict(d.idempotencyKey);
      return;
    }
    this.posted.set(d.idempotencyKey, body);
    for (const p of d.postings) this.balances.set(p.accountKey, (this.balances.get(p.accountKey) ?? 0n) + p.amount);
  }
  bal(k: string): bigint {
    return this.balances.get(k) ?? 0n;
  }
  snapshot(): Record<string, string> {
    return Object.fromEntries([...this.balances].filter(([, v]) => v !== 0n).map(([k, v]) => [k, v.toString()]).sort());
  }
}

type Step = { event: TransferEvent; state: TransferState; effects: TransferEffect[] };
type Run = { state: TransferState; effects: TransferEffect[]; ledger: Ledger; steps: Step[] };

/** The postings one effect makes, through the entry builders. */
function entryFor(fx: TransferEffect, e: TransferEvent, p: Params): JournalDraft | null {
  if (fx === "post_release") return transferReleaseEntry({ transferId: TRANSFER, userId: USER, ...p });
  if (fx === "post_sent") return transferSentEntry({ transferId: TRANSFER, userId: USER, holderKey: HOLDER, amount: p.amount });
  if (fx === "post_complete") {
    if (e.t !== "fee_measured") throw new Error("post_complete without a measured fee");
    return transferCompleteEntry({ transferId: TRANSFER, userId: USER, holderKey: HOLDER, buffer: p.buffer, actualFee: e.feeUsd });
  }
  return null;
}

/**
 * Reserves, then folds the events, applying each effect through the entry builders. Like the real worker,
 * a transition is one transaction: if a posting fails (an idempotency conflict), nothing of it is applied.
 */
function run(events: TransferEvent[], p: Params): Run {
  let ledger = new Ledger();
  ledger.balances.set(userAvailable(USER), -START); // credit-normal: a balance of START
  ledger.post(transferReserveEntry({ transferId: TRANSFER, userId: USER, amount: p.amount, buffer: p.buffer }));
  let state: TransferState = "reserved";
  const effects: TransferEffect[] = [];
  const steps: Step[] = [];
  for (const e of events) {
    const r = transition(state, e);
    if ("conflict" in r) continue; // the caller applies nothing
    const staged = ledger.clone();
    try {
      for (const fx of r.effects) {
        const d = entryFor(fx, e, p);
        if (d) staged.post(d);
      }
    } catch (err) {
      if (err instanceof IdempotencyConflict) continue; // rolled back: state and ledger unchanged
      throw err;
    }
    ledger = staged;
    state = r.next;
    effects.push(...r.effects);
    steps.push({ event: e, state, effects: r.effects });
  }
  return { state, effects, ledger, steps };
}

const paramsArb: fc.Arbitrary<Params> = fc.record({
  amount: fc.bigInt({ min: 1n, max: 10n ** 10n }).map(usd),
  buffer: fc.bigInt({ min: 1n, max: 10n ** 7n }).map(usd),
});
const feeArb = fc.bigInt({ min: 0n, max: 3n * 10n ** 7n }).map(usd); // below, at and above any buffer

const anyEvent: fc.Arbitrary<TransferEvent> = fc.oneof(
  fc.constant<TransferEvent>({ t: "precheck_failed", reason: "x" }),
  fc.bigInt({ min: 0n, max: 10n ** 6n }).map((fromBlock): TransferEvent => ({ t: "sending_started", fromBlock })),
  fc.constantFrom<TransferEvent>({ t: "transfer_ok", txHash: H }, { t: "transfer_ok", txHash: null }),
  fc.constant<TransferEvent>({ t: "transfer_rejected", code: "X" }),
  fc.constant<TransferEvent>({ t: "transfer_unknown" }),
  fc.constant<TransferEvent>({ t: "stale" }),
  fc.constant<TransferEvent>({ t: "chain_seen", txHash: H }),
  fc.constant<TransferEvent>({ t: "chain_absent_past_window" }),
  feeArb.map((feeUsd): TransferEvent => ({ t: "fee_measured", feeUsd })),
  fc.constant<TransferEvent>({ t: "principal_missing" }),
);

/**
 * A provider history, in its canonical order: `head`, then the racing observations `race` (the transfer
 * answer, the stale sweep and chain evidence can land in any order relative to each other), then `tail`.
 */
type History = { head: TransferEvent[]; race: TransferEvent[]; tail: TransferEvent[] };

const started: TransferEvent = { t: "sending_started", fromBlock: 1n };
const ok: TransferEvent = { t: "transfer_ok", txHash: H };
const okNull: TransferEvent = { t: "transfer_ok", txHash: null };
const unknown: TransferEvent = { t: "transfer_unknown" };
const stale: TransferEvent = { t: "stale" };
const seen: TransferEvent = { t: "chain_seen", txHash: H };
const absent: TransferEvent = { t: "chain_absent_past_window" };
const rejected: TransferEvent = { t: "transfer_rejected", code: "X" };
const missing: TransferEvent = { t: "principal_missing" };

function histories(fee: Usd): History[] {
  const measured: TransferEvent = { t: "fee_measured", feeUsd: fee };
  return [
    { head: [{ t: "precheck_failed", reason: "x" }], race: [], tail: [] },
    { head: [started], race: [{ t: "transfer_rejected", code: "X" }], tail: [] },
    { head: [started], race: [ok, seen], tail: [measured] },
    { head: [started], race: [ok, stale, seen], tail: [measured] },
    { head: [started], race: [okNull, seen], tail: [measured] },
    { head: [started], race: [unknown, stale, seen], tail: [measured] },
    { head: [started], race: [stale, seen], tail: [measured] },
    { head: [started], race: [unknown, stale], tail: [absent] },
    { head: [started], race: [unknown, stale], tail: [rejected] },
    { head: [started], race: [unknown], tail: [absent, seen, measured] },
    { head: [started], race: [ok], tail: [missing] },
    // Redelivered chain evidence and fee after a missing principal must not complete it (Review Focus 4).
    { head: [started], race: [ok, seen], tail: [missing, seen, measured] },
    { head: [started], race: [ok], tail: [missing, ok, seen, measured, seen] },
  ];
}

const canonical = (h: History): TransferEvent[] => [...h.head, ...h.race, ...h.tail];

/** The race reordered by `order`, then each `dupes` entry redelivers an event at a later position. */
function perturb(h: History, order: number[], dupes: Array<[number, number]>): TransferEvent[] {
  const race = h.race
    .map((e, i) => ({ e, k: (order[i % order.length] ?? 0) * 100 + i }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.e);
  const out = [...h.head, ...race, ...h.tail];
  for (const [which, gap] of dupes) {
    const i = which % out.length;
    const copy = out[i];
    if (copy) out.splice(i + 1 + (gap % (out.length - i)), 0, copy); // a redelivery comes after the original
  }
  return out;
}

const count = (fx: TransferEffect[], x: TransferEffect): number => fx.filter((e) => e === x).length;

/** Arbitrary sequences, half of them starting from a send whose wallet call answered ok. */
const anySequence: fc.Arbitrary<TransferEvent[]> = fc
  .tuple(fc.boolean(), fc.array(anyEvent, { maxLength: 30 }))
  .map(([fromSent, rest]) => (fromSent ? [started, ok, ...rest] : rest));

describe("transfer machine properties", () => {
  // Runs over the curated histories above, not arbitrary sequences: only events that genuinely race are permuted.
  // Some orders are different histories by design (D5): a stale sweep before a rejection means the refusal came
  // after Unknown and is not believed (send_unseen, reserve held), while a rejection before it releases.
  it("any shuffled, duplicated event sequence ends in the same ledger as its canonical order", () => {
    fc.assert(
      fc.property(
        paramsArb,
        feeArb,
        fc.nat({ max: 12 }),
        fc.array(fc.nat(), { minLength: 4, maxLength: 4 }),
        fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 6 }),
        (p, fee, which, order, dupes) => {
          const h = histories(fee)[which];
          if (!h) throw new Error("no history");
          const base = run(canonical(h), p);
          const other = run(perturb(h, order, dupes), p);
          expect(other.state).toBe(base.state);
          expect(other.ledger.snapshot()).toEqual(base.ledger.snapshot());
          // Every ledger effect of a legitimate history is emitted once, however often its events arrive.
          for (const x of ["post_release", "post_sent", "post_complete"] as const) {
            expect(count(other.effects, x)).toBe(count(base.effects, x));
            expect(count(other.effects, x)).toBeLessThanOrEqual(1);
          }
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("the canonical histories reach the expected ends", () => {
    const p = { amount: usd(50_000_000n), buffer: usd(100_000n) };
    const ends = histories(usd(60_000n)).map((h) => run(canonical(h), p).state);
    expect(ends).toEqual([
      "failed",
      "failed",
      "completed",
      "completed",
      "completed",
      "completed",
      "completed",
      "send_unseen",
      "send_unseen",
      "completed",
      "needs_review",
      "needs_review",
      "needs_review",
    ]);
  });

  it("reserve then release returns available to the start", () => {
    fc.assert(
      fc.property(paramsArb, anySequence, (p, events) => {
        const r = run(events, p);
        if (count(r.effects, "post_release") > 0) {
          expect(-r.ledger.bal(userAvailable(USER))).toBe(START);
          expect(r.ledger.bal(userReserved(USER))).toBe(0n);
          expect(r.ledger.bal(HOLDER)).toBe(0n);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("no sequence releases after post_sent", () => {
    fc.assert(
      fc.property(paramsArb, anySequence, (p, events) => {
        const { effects } = run(events, p);
        const sent = effects.indexOf("post_sent");
        if (sent >= 0) expect(effects.slice(sent)).not.toContain("post_release");
        expect(count(effects, "post_release")).toBeLessThanOrEqual(1);
        const complete = effects.indexOf("post_complete");
        if (complete >= 0) expect(sent).toBeGreaterThanOrEqual(0);
        if (complete >= 0) expect(sent).toBeLessThan(complete);
      }),
      { numRuns: 1000 },
    );
  });

  it("across any sequence the reserve never goes negative and the user never pays more than amount + buffer", () => {
    fc.assert(
      fc.property(paramsArb, anySequence, (p, events) => {
        const { ledger } = run(events, p);
        const reserved = -ledger.bal(userReserved(USER));
        const paid = START + ledger.bal(userAvailable(USER));
        expect(reserved).toBeGreaterThanOrEqual(0n);
        expect(reserved).toBeLessThanOrEqual(p.amount + p.buffer);
        expect(paid).toBeGreaterThanOrEqual(0n);
        expect(paid).toBeLessThanOrEqual(p.amount + p.buffer);
      }),
      { numRuns: 1000 },
    );
  });

  it("once principal_missing or needs_review is reached, no later post_sent or post_complete is emitted", () => {
    fc.assert(
      fc.property(paramsArb, anySequence, (p, events) => {
        const { steps } = run(events, p);
        const from = steps.findIndex((s) => s.event.t === "principal_missing" || s.state === "needs_review");
        if (from < 0) return;
        for (const s of steps.slice(from + 1)) {
          expect(s.effects).not.toContain("post_sent");
          expect(s.effects).not.toContain("post_complete");
        }
        if (steps[from]?.state === "needs_review") {
          for (const s of steps.slice(from)) expect(s.state).toBe("needs_review");
        }
      }),
      { numRuns: 2000 },
    );
  });

  it("completed never follows principal_missing", () => {
    fc.assert(
      fc.property(paramsArb, anySequence, (p, events) => {
        const { steps } = run(events, p);
        const from = steps.findIndex((s) => s.event.t === "principal_missing");
        if (from < 0) return;
        for (const s of steps.slice(from)) expect(s.state).not.toBe("completed");
      }),
      { numRuns: 2000 },
    );
  });

  it("the arbitrary generator reaches principal_missing after sent, then redelivered evidence (coverage)", () => {
    const r = run([started, ok, missing, seen, { t: "fee_measured", feeUsd: usd(1n) }, seen], { amount: usd(10n), buffer: usd(5n) });
    expect(r.state).toBe("needs_review");
    expect(r.effects).toEqual(["post_sent", "flag_review", "flag_review", "flag_review", "flag_review"]);
  });

  it("a completed transfer leaves reserved empty and charges the user at most the buffer", () => {
    fc.assert(
      fc.property(paramsArb, feeArb, fc.array(fc.nat(), { minLength: 4, maxLength: 4 }), (p, fee, order) => {
        const h = histories(fee)[2];
        if (!h) throw new Error("no history");
        const r = run(perturb(h, order, []), p);
        expect(r.state).toBe("completed");
        expect(r.ledger.bal(userReserved(USER))).toBe(0n);
        const paid = START + r.ledger.bal(userAvailable(USER)); // START - available
        expect(paid).toBe(p.amount + (fee < p.buffer ? fee : p.buffer));
      }),
      { numRuns: 500 },
    );
  });
});
