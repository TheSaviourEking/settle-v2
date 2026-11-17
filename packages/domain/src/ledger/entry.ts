import type { Asset, Chain, Usd } from "@settle/contracts";
import { holder, normalSide, userAvailable, type AccountKind } from "./accounts.js";

/** Positive is a debit, negative a credit. Currency is implied USD in Phase 1. */
export type Posting = { accountKey: string; amount: bigint };

export type JournalDraft = {
  kind: "deposit" | "adjustment" | "opening_balance";
  idempotencyKey: string;
  postings: Posting[];
  cause: Record<string, string>;
};

export class EmptyEntryError extends Error {
  constructor() {
    super("Journal entry has no postings");
    this.name = "EmptyEntryError";
  }
}

export class UnbalancedEntryError extends Error {
  constructor(sum: bigint) {
    super(`Journal entry postings sum to ${sum}, expected 0`);
    this.name = "UnbalancedEntryError";
  }
}

export function draftEntry(d: JournalDraft): JournalDraft {
  if (d.postings.length === 0) throw new EmptyEntryError();
  if (d.postings.some((p) => p.amount === 0n)) throw new RangeError("Posting amount must be non-zero");
  const sum = d.postings.reduce((s, p) => s + p.amount, 0n);
  if (sum !== 0n) throw new UnbalancedEntryError(sum);
  return d;
}

export function depositEntry(args: {
  userId: string;
  provider: string;
  providerAccountId: string;
  asset: Asset;
  chain: Chain;
  txHash: string;
  logIndex: number;
  amount: Usd;
}): JournalDraft {
  const txHash = args.txHash.toLowerCase();
  return draftEntry({
    kind: "deposit",
    idempotencyKey: `deposit:${args.chain}:${txHash}:${args.logIndex}`,
    postings: [
      { accountKey: holder(args.provider, args.providerAccountId, args.asset), amount: args.amount },
      { accountKey: userAvailable(args.userId), amount: -args.amount },
    ],
    cause: { chain: args.chain, txHash, logIndex: String(args.logIndex) },
  });
}

export function displayBalance(kind: AccountKind, sum: bigint): bigint {
  return normalSide(kind) === "debit" ? sum : -sum;
}
