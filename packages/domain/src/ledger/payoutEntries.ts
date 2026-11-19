import type { JournalDraft, Usd } from "@settle/contracts";
import { assertSegment, settleFeeWallet, settleFees, settleNetworkCosts, userAvailable, userReserved } from "./accounts.js";
import { draftEntry } from "./entry.js";

function positive(name: string, v: Usd): void {
  if (v <= 0n) throw new RangeError(`${name} must be positive`);
}

/** Moves funds from available to reserved (both credit-normal: Dr available, Cr reserved). */
export function payoutReserveEntry(args: { payoutId: string; userId: string; amount: Usd }): JournalDraft {
  positive("Payout amount", args.amount);
  assertSegment("payoutId", args.payoutId);
  return draftEntry({
    kind: "payout_reserve",
    idempotencyKey: `payout:${args.payoutId}:reserve`,
    postings: [
      { accountKey: userAvailable(args.userId), amount: args.amount },
      { accountKey: userReserved(args.userId), amount: -args.amount },
    ],
    cause: { payoutId: args.payoutId },
  });
}

export function payoutReleaseEntry(args: { payoutId: string; userId: string; amount: Usd }): JournalDraft {
  positive("Payout amount", args.amount);
  assertSegment("payoutId", args.payoutId);
  return draftEntry({
    kind: "payout_release",
    idempotencyKey: `payout:${args.payoutId}:release`,
    postings: [
      { accountKey: userReserved(args.userId), amount: args.amount },
      { accountKey: userAvailable(args.userId), amount: -args.amount },
    ],
    cause: { payoutId: args.payoutId },
  });
}

/**
 * Dr reserved / Cr holder for the full amount (the funds left on a refund path).
 * Mutually exclusive with `payoutCompleteEntry` for a payout: each consumes the full reserve,
 * and the payout state machine guarantees at most one of them is ever emitted.
 */
export function payoutSentEntry(args: { payoutId: string; userId: string; holderKey: string; amount: Usd }): JournalDraft {
  positive("Payout amount", args.amount);
  assertSegment("payoutId", args.payoutId);
  return draftEntry({
    kind: "payout_sent",
    idempotencyKey: `payout:${args.payoutId}:sent`,
    postings: [
      { accountKey: userReserved(args.userId), amount: args.amount },
      { accountKey: args.holderKey, amount: -args.amount },
    ],
    cause: { payoutId: args.payoutId },
  });
}

/**
 * Dr available / Cr holder for the full amount: the funding transfer landed after the payout failed and its
 * reserve was released, so the money left after all. The provider's refund then credits available as an
 * ordinary deposit, so the person is credited exactly once overall. Follows `payoutReleaseEntry` only.
 */
export function payoutLateSentEntry(args: { payoutId: string; userId: string; holderKey: string; amount: Usd }): JournalDraft {
  positive("Payout amount", args.amount);
  assertSegment("payoutId", args.payoutId);
  return draftEntry({
    kind: "payout_late_sent",
    idempotencyKey: `payout:${args.payoutId}:late_sent`,
    postings: [
      { accountKey: userAvailable(args.userId), amount: args.amount },
      { accountKey: args.holderKey, amount: -args.amount },
    ],
    cause: { payoutId: args.payoutId },
  });
}

/**
 * D8: Dr reserved / Cr holder for the amount; Dr fee wallet / Cr fees for the fee (omitted when zero).
 * Mutually exclusive with `payoutSentEntry` for a payout: each consumes the full reserve,
 * and the payout state machine guarantees at most one of them is ever emitted.
 */
export function payoutCompleteEntry(args: {
  payoutId: string;
  userId: string;
  holderKey: string;
  amount: Usd;
  feeUsd: Usd;
}): JournalDraft {
  positive("Payout amount", args.amount);
  if (args.feeUsd < 0n) throw new RangeError("Fee must not be negative");
  assertSegment("payoutId", args.payoutId);
  const postings = [
    { accountKey: userReserved(args.userId), amount: args.amount },
    { accountKey: args.holderKey, amount: -args.amount },
  ];
  if (args.feeUsd > 0n) {
    postings.push(
      { accountKey: settleFeeWallet(), amount: args.feeUsd },
      { accountKey: settleFees(), amount: -args.feeUsd },
    );
  }
  return draftEntry({
    kind: "payout_complete",
    idempotencyKey: `payout:${args.payoutId}:complete`,
    postings,
    cause: { payoutId: args.payoutId },
  });
}

/** The funding transfer's network fee: Dr network costs / Cr holder. */
export function networkCostEntry(args: { payoutId: string; holderKey: string; feeUsd: Usd }): JournalDraft {
  positive("Network fee", args.feeUsd);
  assertSegment("payoutId", args.payoutId);
  return draftEntry({
    kind: "network_cost",
    idempotencyKey: `payout:${args.payoutId}:network_fee`,
    postings: [
      { accountKey: settleNetworkCosts(), amount: args.feeUsd },
      { accountKey: args.holderKey, amount: -args.feeUsd },
    ],
    cause: { payoutId: args.payoutId },
  });
}
