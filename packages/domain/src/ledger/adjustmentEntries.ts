import { usd, type JournalDraft, type Usd } from "@settle/contracts";
import { assertSegment, externalFeeSweeps, settleFeeWallet, settleLosses, settleSuspense, userAvailable } from "./accounts.js";
import { draftEntry } from "./entry.js";

export type AdjustmentSpec =
  | { template: "credit_user" | "debit_user"; userId: string; holderKey: string; amount: Usd }
  | { template: "holder_loss" | "holder_surplus"; holderKey: string; amount: Usd }
  | { template: "suspense_to_user"; userId: string; amount: Usd }
  | { template: "fee_wallet_sweep"; amount: Usd };

function positive(v: Usd): void {
  if (v <= 0n) throw new RangeError("Adjustment amount must be positive");
}

function holderKey(k: string): string {
  if (!k.startsWith("holder:")) throw new RangeError("holderKey must start with holder:");
  return k;
}

/** Journal draft for an operator adjustment. Positive posting is a debit. Never touches a reserved account. */
export function adjustmentEntry(spec: AdjustmentSpec, adjustmentId: string): JournalDraft {
  positive(spec.amount);
  assertSegment("adjustmentId", adjustmentId);
  const a = spec.amount;
  let postings: JournalDraft["postings"];
  switch (spec.template) {
    case "credit_user":
      postings = [
        { accountKey: holderKey(spec.holderKey), amount: a },
        { accountKey: userAvailable(assertSegment("userId", spec.userId)), amount: -a },
      ];
      break;
    case "debit_user":
      postings = [
        { accountKey: userAvailable(assertSegment("userId", spec.userId)), amount: a },
        { accountKey: holderKey(spec.holderKey), amount: -a },
      ];
      break;
    case "holder_loss":
      postings = [
        { accountKey: settleLosses(), amount: a },
        { accountKey: holderKey(spec.holderKey), amount: -a },
      ];
      break;
    case "holder_surplus":
      postings = [
        { accountKey: holderKey(spec.holderKey), amount: a },
        { accountKey: settleSuspense(), amount: -a },
      ];
      break;
    case "suspense_to_user":
      postings = [
        { accountKey: settleSuspense(), amount: a },
        { accountKey: userAvailable(assertSegment("userId", spec.userId)), amount: -a },
      ];
      break;
    case "fee_wallet_sweep":
      postings = [
        { accountKey: externalFeeSweeps(), amount: a },
        { accountKey: settleFeeWallet(), amount: -a },
      ];
      break;
  }
  return draftEntry({
    kind: "adjustment",
    idempotencyKey: `adjustment:${adjustmentId}`,
    postings,
    cause: { adjustmentId, template: spec.template },
  });
}

/** Negates every posting of an adjustment, recording which adjustment it reverses. */
export function reverseEntry(original: JournalDraft, adjustmentId: string): JournalDraft {
  assertSegment("adjustmentId", adjustmentId);
  const reverses = original.cause.adjustmentId;
  if (!reverses) throw new RangeError("Only an adjustment entry can be reversed");
  return draftEntry({
    kind: "adjustment",
    idempotencyKey: `adjustment:${adjustmentId}`,
    postings: original.postings.map((p) => ({ accountKey: p.accountKey, amount: -p.amount })),
    cause: { adjustmentId, template: "reverse", reverses },
  });
}

const USER_AVAILABLE = /^user:([^:]+):available$/;

/**
 * Each user whose available balance the entry debits (a positive posting on `user:{id}:available`), with the amount:
 * `debit_user`, and the reversal of `credit_user` or `suspense_to_user` (P16). The caller refuses the entry when a
 * user's balance is below it (D10: no debt model).
 */
export function debitedUsers(d: JournalDraft): Array<{ userId: string; amount: Usd }> {
  const out: Array<{ userId: string; amount: Usd }> = [];
  for (const p of d.postings) {
    const userId = USER_AVAILABLE.exec(p.accountKey)?.[1];
    if (userId !== undefined && p.amount > 0n) out.push({ userId, amount: usd(p.amount) });
  }
  return out;
}

/** True when an adjustment is large enough to require an owner's sign-off. */
export function needsOwner(amount: Usd, ownerAbove: Usd): boolean {
  return amount >= ownerAbove;
}
