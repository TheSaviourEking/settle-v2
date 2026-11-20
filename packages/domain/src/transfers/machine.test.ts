import { describe, expect, it } from "vitest";
import { TRANSFER_STATES, usd, type TransferState } from "@settle/contracts";
import { transition, type TransferEvent } from "./machine.js";

const H = "0x" + "a".repeat(64);
const ev = {
  precheck_failed: { t: "precheck_failed", reason: "balance" },
  sending_started: { t: "sending_started", fromBlock: 100n },
  transfer_ok: { t: "transfer_ok", txHash: H },
  transfer_ok_null: { t: "transfer_ok", txHash: null },
  transfer_rejected: { t: "transfer_rejected", code: "INSUFFICIENT" },
  transfer_unknown: { t: "transfer_unknown" },
  stale: { t: "stale" },
  chain_seen: { t: "chain_seen", txHash: H },
  chain_absent_past_window: { t: "chain_absent_past_window" },
  fee_measured: { t: "fee_measured", feeUsd: usd(60_000n) },
  principal_missing: { t: "principal_missing" },
} satisfies Record<string, TransferEvent>;
type Name = keyof typeof ev;

const STAY = "stay";
const REVIEW = "review";
const CONFLICT = "conflict";
/** Flagged for a person, state unchanged. */
const FLAG = "flag";
type Expect = typeof STAY | typeof REVIEW | typeof CONFLICT | typeof FLAG | { next: TransferState; effects: string[] };

/** The full transition table: every state against every event. */
const TABLE: Record<TransferState, Record<Name, Expect>> = {
  reserved: {
    precheck_failed: { next: "failed", effects: ["post_release"] },
    sending_started: { next: "sending", effects: [] },
    transfer_ok: REVIEW,
    transfer_ok_null: REVIEW,
    transfer_rejected: REVIEW,
    transfer_unknown: REVIEW,
    stale: REVIEW,
    chain_seen: REVIEW,
    chain_absent_past_window: STAY,
    fee_measured: REVIEW,
    principal_missing: REVIEW,
  },
  sending: {
    precheck_failed: CONFLICT,
    sending_started: CONFLICT,
    transfer_ok: { next: "sent", effects: ["post_sent"] },
    transfer_ok_null: { next: "send_unknown", effects: [] },
    transfer_rejected: { next: "failed", effects: ["post_release"] },
    transfer_unknown: { next: "send_unknown", effects: [] },
    stale: { next: "send_unknown", effects: [] },
    chain_seen: { next: "sent", effects: ["post_sent"] },
    chain_absent_past_window: STAY,
    fee_measured: REVIEW,
    principal_missing: REVIEW,
  },
  send_unknown: {
    precheck_failed: CONFLICT,
    sending_started: CONFLICT,
    transfer_ok: STAY,
    transfer_ok_null: STAY,
    transfer_rejected: REVIEW,
    transfer_unknown: STAY,
    stale: STAY,
    chain_seen: { next: "sent", effects: ["post_sent"] },
    chain_absent_past_window: REVIEW,
    fee_measured: REVIEW,
    principal_missing: REVIEW,
  },
  sent: {
    precheck_failed: CONFLICT,
    sending_started: CONFLICT,
    transfer_ok: STAY,
    transfer_ok_null: STAY,
    transfer_rejected: REVIEW,
    transfer_unknown: STAY,
    stale: STAY,
    chain_seen: STAY,
    chain_absent_past_window: STAY,
    fee_measured: { next: "completed", effects: ["post_complete"] },
    principal_missing: REVIEW,
  },
  completed: {
    precheck_failed: CONFLICT,
    sending_started: CONFLICT,
    transfer_ok: STAY,
    transfer_ok_null: STAY,
    transfer_rejected: REVIEW,
    transfer_unknown: STAY,
    stale: STAY,
    chain_seen: STAY,
    chain_absent_past_window: STAY,
    fee_measured: STAY,
    principal_missing: REVIEW,
  },
  failed: {
    precheck_failed: STAY,
    sending_started: CONFLICT,
    transfer_ok: FLAG,
    transfer_ok_null: FLAG,
    transfer_rejected: STAY,
    transfer_unknown: STAY,
    stale: STAY,
    chain_seen: FLAG,
    chain_absent_past_window: STAY,
    fee_measured: FLAG,
    principal_missing: STAY,
  },
  needs_review: {
    precheck_failed: CONFLICT,
    sending_started: CONFLICT,
    transfer_ok: STAY,
    transfer_ok_null: STAY,
    transfer_rejected: STAY,
    transfer_unknown: STAY,
    stale: STAY,
    chain_seen: { next: "sent", effects: ["post_sent"] },
    chain_absent_past_window: STAY,
    fee_measured: STAY,
    principal_missing: STAY,
  },
};

function expected(state: TransferState, x: Expect): unknown {
  if (x === STAY) return { next: state, effects: [] };
  if (x === REVIEW) return { next: "needs_review", effects: ["flag_review"] };
  if (x === CONFLICT) return { conflict: true };
  if (x === FLAG) return { next: state, effects: ["flag_review"] };
  return x;
}

describe("transfer transition table", () => {
  it("covers every state", () => {
    expect(Object.keys(TABLE).sort()).toEqual([...TRANSFER_STATES].sort());
  });

  for (const state of TRANSFER_STATES) {
    for (const name of Object.keys(ev) as Name[]) {
      const x = TABLE[state][name];
      const label = typeof x === "string" ? x : `${x.next} (${x.effects.join(", ") || "no effects"})`;
      it(`${state} + ${name} -> ${label}`, () => {
        expect(transition(state, ev[name])).toEqual(expected(state, TABLE[state][name]));
      });
    }
  }
});

describe("transfer rules called out by the brief", () => {
  it("a rejected answer after unknown goes to review, never release", () => {
    expect(transition("send_unknown", ev.transfer_rejected)).toEqual({ next: "needs_review", effects: ["flag_review"] });
  });

  it("an unknown transfer with no chain evidence past the window goes to review with the reserve held", () => {
    expect(transition("send_unknown", ev.chain_absent_past_window)).toEqual({ next: "needs_review", effects: ["flag_review"] });
  });

  it("chain evidence that beats the transfer answer posts sent once; the later ok is a repeat", () => {
    expect(transition("sending", ev.chain_seen)).toEqual({ next: "sent", effects: ["post_sent"] });
    expect(transition("sent", ev.transfer_ok)).toEqual({ next: "sent", effects: [] });
  });

  it("late evidence after review resolves to sent", () => {
    expect(transition("needs_review", ev.chain_seen)).toEqual({ next: "sent", effects: ["post_sent"] });
  });

  it("fee_measured completes only from sent", () => {
    for (const s of TRANSFER_STATES) {
      const r = transition(s, ev.fee_measured);
      if (s === "sent") expect(r).toEqual({ next: "completed", effects: ["post_complete"] });
      else expect("effects" in r && r.effects.includes("post_complete")).toBe(false);
    }
  });

  it("a missing principal sends a sent transfer to review, never to completed", () => {
    expect(transition("sent", ev.principal_missing)).toEqual({ next: "needs_review", effects: ["flag_review"] });
  });

  it("money seen leaving a failed transfer is flagged, and failed stays absorbing: nothing can post after its release", () => {
    for (const e of [ev.transfer_ok, ev.chain_seen, ev.fee_measured]) {
      expect(transition("failed", e)).toEqual({ next: "failed", effects: ["flag_review"] });
    }
  });

  it("only reserved and sending ever release; no state but reserved accepts sending_started", () => {
    for (const s of TRANSFER_STATES) {
      for (const name of Object.keys(ev) as Name[]) {
        const r = transition(s, ev[name]);
        if ("effects" in r && r.effects.includes("post_release")) expect(["reserved", "sending"]).toContain(s);
      }
      if (s !== "reserved") expect(transition(s, ev.sending_started)).toEqual({ conflict: true });
    }
  });
});
