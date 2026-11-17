import type { AccountKind, Asset, Chain, JournalDraft, Usd } from "@settle/contracts";
import { assertSegment, holder, normalSide, userAvailable } from "./accounts.js";

export type { JournalDraft, Posting } from "@settle/contracts";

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

/** The idempotency key was already used for an entry with a different kind or postings. */
export class IdempotencyConflictError extends Error {
  constructor(idempotencyKey: string) {
    super(`Journal entry ${idempotencyKey} already exists with a different payload`);
    this.name = "IdempotencyConflictError";
  }
}

export function draftEntry(d: JournalDraft): JournalDraft {
  if (d.postings.length === 0) throw new EmptyEntryError();
  if (d.postings.some((p) => p.amount === 0n)) throw new RangeError("Posting amount must be non-zero");
  const sum = d.postings.reduce((s, p) => s + p.amount, 0n);
  if (sum !== 0n) throw new UnbalancedEntryError(sum);
  return d;
}

const EVM_HASH = /^0x[0-9a-f]{64}$/;
const SOLANA_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{43,88}$/;

/** EVM hashes are lowercased; Solana signatures are case-sensitive base58 and kept as-is. Throws RangeError on a malformed hash. */
export function normalizeTxHash(chain: Chain, txHash: string): string {
  const normalized = chain === "solana" ? txHash : txHash.toLowerCase();
  const re = chain === "solana" ? SOLANA_SIGNATURE : EVM_HASH;
  if (!re.test(normalized)) throw new RangeError(`Invalid ${chain} transaction hash`);
  return normalized;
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
  if (args.amount <= 0n) throw new RangeError("Deposit amount must be positive");
  if (!Number.isInteger(args.logIndex) || args.logIndex < 0) {
    throw new RangeError("logIndex must be a non-negative integer");
  }
  assertSegment("userId", args.userId);
  assertSegment("provider", args.provider);
  assertSegment("providerAccountId", args.providerAccountId);
  const txHash = normalizeTxHash(args.chain, args.txHash);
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
