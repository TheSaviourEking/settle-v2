import type { JournalDraft, Posting, Usd } from "@settle/contracts";
import { assertSegment, settleNetworkCosts, userAvailable, userReserved } from "./accounts.js";
import { draftEntry } from "./entry.js";

function positive(name: string, v: Usd): void {
  if (v <= 0n) throw new RangeError(`${name} must be positive`);
}

type Reserve = { transferId: string; userId: string; amount: Usd; buffer: Usd };

function reserveTotal(args: Reserve): Usd {
  positive("Transfer amount", args.amount);
  positive("Fee buffer", args.buffer);
  assertSegment("transferId", args.transferId);
  return (args.amount + args.buffer) as Usd;
}

/** D6: moves `amount + buffer` from available to reserved (both credit-normal: Dr available, Cr reserved). */
export function transferReserveEntry(args: Reserve): JournalDraft {
  const total = reserveTotal(args);
  return draftEntry({
    kind: "transfer_reserve",
    idempotencyKey: `transfer:${args.transferId}:reserve`,
    postings: [
      { accountKey: userAvailable(args.userId), amount: total },
      { accountKey: userReserved(args.userId), amount: -total },
    ],
    cause: { transferId: args.transferId },
  });
}

/**
 * D6: the reverse of the reserve, the whole `amount + buffer`. Only for a transfer that failed before any money
 * moved: the state machine never emits `post_release` after `post_sent`.
 */
export function transferReleaseEntry(args: Reserve): JournalDraft {
  const total = reserveTotal(args);
  return draftEntry({
    kind: "transfer_release",
    idempotencyKey: `transfer:${args.transferId}:release`,
    postings: [
      { accountKey: userReserved(args.userId), amount: total },
      { accountKey: userAvailable(args.userId), amount: -total },
    ],
    cause: { transferId: args.transferId },
  });
}

/** D6: the principal left the sender's wallet: Dr reserved / Cr the USDC holder, `amount`. The buffer stays reserved. */
export function transferSentEntry(args: { transferId: string; userId: string; holderKey: string; amount: Usd }): JournalDraft {
  positive("Transfer amount", args.amount);
  assertSegment("transferId", args.transferId);
  return draftEntry({
    kind: "transfer_sent",
    idempotencyKey: `transfer:${args.transferId}:sent`,
    postings: [
      { accountKey: userReserved(args.userId), amount: args.amount },
      { accountKey: args.holderKey, amount: -args.amount },
    ],
    cause: { transferId: args.transferId },
  });
}

/**
 * D2/D6: settles the buffer once the actual network fee is measured. The user is charged `min(actualFee, buffer)`;
 * any excess is Settle's cost (Dr `settle:network_costs`); the holder is credited the whole actual fee; the unused
 * buffer goes back to available. Zero-amount postings are omitted. Follows `transferSentEntry` only.
 */
export function transferCompleteEntry(args: {
  transferId: string;
  userId: string;
  holderKey: string;
  buffer: Usd;
  actualFee: Usd;
}): JournalDraft {
  positive("Fee buffer", args.buffer);
  if (args.actualFee < 0n) throw new RangeError("Network fee must not be negative");
  assertSegment("transferId", args.transferId);
  const charged = args.actualFee < args.buffer ? args.actualFee : args.buffer;
  const excess = args.actualFee - charged;
  const unused = args.buffer - charged;
  const postings: Posting[] = [];
  if (charged > 0n) postings.push({ accountKey: userReserved(args.userId), amount: charged });
  if (excess > 0n) postings.push({ accountKey: settleNetworkCosts(), amount: excess });
  if (args.actualFee > 0n) postings.push({ accountKey: args.holderKey, amount: -args.actualFee });
  if (unused > 0n) {
    postings.push(
      { accountKey: userReserved(args.userId), amount: unused },
      { accountKey: userAvailable(args.userId), amount: -unused },
    );
  }
  return draftEntry({
    kind: "transfer_complete",
    idempotencyKey: `transfer:${args.transferId}:complete`,
    postings,
    cause: { transferId: args.transferId },
  });
}
