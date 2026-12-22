import { newId, normalizeAddress, type Chain, type Usd } from "@settle/contracts";
import {
  depositEntry,
  holder,
  matchIntent,
  newSerial,
  normalizeTxHash,
  REQUIRED_CONFIRMATIONS,
  userAvailable,
} from "@settle/domain";
import type {
  AddressOwner,
  ChainObserver,
  Clock,
  DepositStatus,
  ErrorReporter,
  Logger,
  ObservedTransfer,
  OutboxRepo,
  RandomSource,
  Repos,
  TransferRecord,
  UnitOfWork,
} from "@settle/ports";
import { noteReceived } from "../compliance/limits.js";
import type { Payable } from "../links/intents.js";
import { payoutTx } from "../payouts/applyTransition.js";
import { linkRefund } from "../payouts/returns.js";
import { writeSendReceipt } from "../transfers/applyTransition.js";
import { enqueuePush } from "../notify/pushQueue.js";

export const DEPOSIT_HINT_TOPIC = "deposit.hint";
export const PAYMENT_RECEIVED_TOPIC = "notify.payment_received";
/** How long the worker waits before re-running a hint that is not conclusive yet. */
export const DEPOSIT_RETRY_MS = 30_000;
/** A transaction the chain still does not know this long after its first hint is dropped. */
export const NOT_FOUND_GRACE_MS = 30 * 60_000;
const SERIAL_ATTEMPTS = 8;
/**
 * One cent. A credit below it (dust) is still posted, since the ledger must equal the chain, but it
 * is not a payment to tell anyone about: no intent match, no receipt, no notification, no activity.
 */
export const RECEIPT_MIN_MICROS = 10_000n;
const CHAINS: ReadonlySet<string> = new Set<Chain>(["base", "ethereum", "bsc", "solana"]);

/** Says where to look, never what to credit. `firstSeenAt` is when any source first reported the transaction. */
export type DepositHint = { chain: Chain; txHash: string; firstSeenAt: Date };
/** `retryAfterMs`: not conclusive yet; the worker must defer the message (re-enqueueing its key is a no-op). */
export type HintResult = "credited" | "ignored" | { retryAfterMs: number };

export type DepositDeps = {
  uow: UnitOfWork;
  clock: Clock;
  observer: ChainObserver;
  random: RandomSource;
  /** Chain/asset pairs that are credited; anything else is recorded as unsupported. */
  payable: Payable;
  /** For a refund that settles a payout for review (payout id only). */
  log: Logger;
  reporter: ErrorReporter;
};

const RETRY: HintResult = Object.freeze({ retryAfterMs: DEPOSIT_RETRY_MS });

/** Null if the hash is malformed for the chain. */
function cleanHash(chain: Chain, txHash: string): string | null {
  try {
    return normalizeTxHash(chain, txHash);
  } catch {
    return null;
  }
}

/**
 * Where a hint came from. Webhook hints are keyed `hook:{chain}:{txHash}`; poller hints
 * `poll:{chain}:{txHash}:{blockNumber}`, so overlapping rescans of a block dedupe, but a tx that is
 * reorged and mined again at another block gets a fresh hint: a stale `ignored` hint (outbox keys
 * dedupe forever) can never block it. Crediting stays exactly-once via the deposits unique key.
 * `firstSeenAt` must come from the server clock, never from a provider payload.
 */
export type HintSource =
  | { source: "hook"; chain: Chain; txHash: string; firstSeenAt: Date }
  | { source: "poll"; chain: Chain; txHash: string; blockNumber: bigint; firstSeenAt: Date };

/** Enqueues a `deposit.hint`. False if the hash is malformed. */
export async function enqueueDepositHint(outbox: OutboxRepo, h: HintSource): Promise<boolean> {
  const txHash = cleanHash(h.chain, h.txHash);
  if (txHash === null) return false;
  const key = h.source === "hook" ? `hook:${h.chain}:${txHash}` : `poll:${h.chain}:${txHash}:${h.blockNumber}`;
  await outbox.enqueue({
    topic: DEPOSIT_HINT_TOPIC,
    key,
    payload: { chain: h.chain, txHash, firstSeenAt: h.firstSeenAt.toISOString() },
  });
  return true;
}

/** The outbox payload back into a hint; null if it is not one. */
export function parseDepositHint(payload: unknown): DepositHint | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.chain !== "string" || !CHAINS.has(p.chain)) return null;
  if (typeof p.txHash !== "string" || typeof p.firstSeenAt !== "string") return null;
  const firstSeenAt = new Date(p.firstSeenAt);
  if (Number.isNaN(firstSeenAt.getTime())) return null;
  return { chain: p.chain as Chain, txHash: p.txHash, firstSeenAt };
}

/**
 * Credits every confirmed, supported transfer in the hinted transaction to a known deposit
 * address, exactly once each, however many times and in whatever order the transaction is hinted.
 * Unconfirmed transfers are never credited: the result is then `retryAfterMs` (confirmed ones in
 * the same transaction are still credited now, each under its own key).
 */
export async function handleDepositHint(deps: DepositDeps, h: DepositHint): Promise<HintResult> {
  if (!CHAINS.has(h.chain)) return "ignored";
  const txHash = cleanHash(h.chain, h.txHash);
  if (txHash === null) return "ignored";

  const now = deps.clock.now();
  const young = now.getTime() - h.firstSeenAt.getTime() < NOT_FOUND_GRACE_MS;
  const found = await deps.observer.transfersInTx(h.chain, txHash);
  // Neither is proof of absence: defer, with no expiry. Only not_found can time out.
  if (found.kind === "unknown" || found.kind === "rejected") return RETRY;
  if (found.value === "not_found") return young ? RETRY : "ignored";

  // Only this transaction on this chain: an observer must not widen the answer.
  const transfers = found.value.filter((x) => x.chain === h.chain && cleanHash(h.chain, x.txHash) === txHash);
  const recipients = transfers.map((x) => normalizeAddress(h.chain, x.to));
  const owners = new Map(
    (await deps.uow.run((r) => r.deposits.ownersOf(h.chain, recipients))).map((o) => [o.address, o] as const),
  );

  // Matching uses the earliest sighting: confirmations and worker lag must not push a payment out of its intent's window.
  const matchAt = h.firstSeenAt.getTime() < now.getTime() ? h.firstSeenAt : now;
  let pending = false;
  let credited = false;
  for (const x of transfers) {
    const owner = owners.get(normalizeAddress(h.chain, x.to));
    if (!owner) continue; // not to one of our users
    // Fail closed: NaN, undefined or a non-integer count must never pass as confirmed.
    if (!(Number.isSafeInteger(x.confirmations) && x.confirmations >= REQUIRED_CONFIRMATIONS[h.chain])) {
      pending = true;
      continue;
    }
    const status = await recordTransfer(deps, { ...x, txHash }, owner, { now, matchAt });
    if (status === "credited") credited = true;
  }
  if (pending) return RETRY;
  return credited ? "credited" : "ignored";
}

/**
 * One confirmed transfer to a known address, in its own transaction. Returns the stored status. A credit from
 * outside Settle (not a send, not a cash-out's refund) is then checked against the day's money-in threshold, in a
 * transaction of its own that can never touch the credit (D8, D20); again on every redelivery, which heals a
 * check that failed after the credit committed.
 */
async function recordTransfer(
  deps: DepositDeps,
  x: ObservedTransfer,
  owner: AddressOwner,
  at: { now: Date; matchAt: Date },
): Promise<DepositStatus> {
  const chain = x.chain;
  const asset = x.asset;
  const amount = x.amount;
  const supported =
    asset !== null &&
    amount !== null &&
    amount > 0n &&
    deps.payable.some((p) => p.chain === chain && p.asset === asset);
  const entry = supported
    ? depositEntry({
        userId: owner.userId,
        provider: owner.provider,
        providerAccountId: owner.providerAccountId,
        asset,
        chain,
        txHash: x.txHash,
        logIndex: x.logIndex,
        amount,
      })
    : null;
  const depositId = newId();

  // Set by the transaction only when it credited money received from outside Settle.
  const credit: { received: { userId: string; depositId: string; amount: Usd; at: Date } | null } = { received: null };
  const status = await payoutTx(deps, async (r, alerts): Promise<DepositStatus> => {
    credit.received = null;
    // 0. Paid from a Settle user's own wallet? Only a send moves money between them (D7). Fixed on the row.
    const fromSettle = chain === "base" && (await paidFromSettle(r, x, owner));
    // 1. The exactly-once gate: one row per (chain, tx_hash, log_index), whoever gets here first.
    const inserted = await r.deposits.insertDeposit({
      id: depositId,
      chain,
      txHash: x.txHash,
      logIndex: x.logIndex,
      userId: owner.userId,
      toAddress: owner.address,
      tokenContract: normalizeAddress(chain, x.tokenContract),
      asset,
      rawAmount: x.rawAmount,
      amount,
      status: entry ? "credited" : "unsupported",
      entryKey: entry?.idempotencyKey ?? null,
      fromSettle,
      createdAt: at.now,
    });
    if (!inserted.created) {
      // Already recorded (a redelivered hint). If it was money received, check the threshold again after this
      // transaction: a first check that failed is made good, and a repeat is a no-op (`markReceiveNotice`).
      const stored = await r.deposits.receivedCredit(chain, x.txHash, x.logIndex);
      if (stored) credit.received = { userId: stored.userId, depositId: stored.id, amount: stored.amount, at: stored.createdAt };
      return inserted.status;
    }
    if (!entry || !asset || amount === null) return "unsupported";

    // 2. Post. The accounts are created at sign-up and provisioning; ensuring them here keeps a
    // real deposit from being stuck behind a missing account.
    await r.ledger.ensureAccount(holder(owner.provider, owner.providerAccountId, asset), "holder");
    await r.ledger.ensureAccount(userAvailable(owner.userId), "user_available");
    const posted = await r.ledger.post(entry);
    if (!posted.created) {
      // The key was posted without its deposit row: never attach a second receipt to it.
      throw new Error(`Journal entry ${entry.idempotencyKey} exists without its deposit`);
    }
    // 2b. D7: a Settle send. Credited above like any deposit, and only there; it never meets a payer's intent
    // or a cash-out's refund. Under the transaction's lock, shared with the send side (`linkSendDeposit`), so
    // whichever records second sees the other: exactly one receipt, written by whichever side comes second.
    if (chain === "base" && asset === "USDC") {
      await r.deposits.lockTx("base", x.txHash);
      const sent = await r.transfers.sentWithHash("base", x.txHash);
      if (sent && isThisSend(sent, owner, amount)) {
        if (!(await r.deposits.linkTransfer(depositId, sent.id))) throw new Error(`deposit ${depositId} could not be linked to its send`);
        await writeSendReceipt(r, deps.random, { depositId, userId: owner.userId, amount, now: at.now }, sent);
        return "credited";
      }
    }
    // The send has not recorded its transaction yet: no receipt and no notice until it says which send it is
    // (`linkSendDeposit`). One no send ever explains is receipted by the poll and goes to a person.
    if (fromSettle) return "credited";
    credit.received = { userId: owner.userId, depositId, amount, at: at.now };
    if (amount < RECEIPT_MIN_MICROS) return "credited"; // dust: credited, never shown

    // 3. Match the oldest open intent for exactly this amount whose window contains the payment.
    const candidates = await r.deposits.openIntents(owner.userId, amount);
    const intentId = matchIntent(candidates, { amount, at: at.matchAt });
    let intent = candidates.find((c) => c.id === intentId) ?? null;
    if (intent && !(await r.deposits.claimIntent(intent.id))) intent = null; // lost a race: no match

    // 3b. D7: no payer was expecting it, and the user has a cash-out coming back: this is its refund
    // (refunds go to the user's own Base address in USDC). Same transaction as the credit, so the money
    // and the link land together. "Back in your balance" replaces "you got paid", and there is no receipt.
    if (!intent && chain === "base" && asset === "USDC") {
      if (await linkRefund(r, alerts, { depositId, userId: owner.userId, amount, now: at.now })) {
        credit.received = null; // the person's own money coming back, not money received
        return "credited";
      }
    }

    // 4. Receipt (serials are random; a collision just draws again), and the fixed-amount link.
    const serial = await insertReceipt(deps.random, async (s) =>
      r.deposits.insertReceipt({
        id: newId(),
        serial: s,
        depositId,
        userId: owner.userId,
        linkId: intent?.linkId ?? null,
        intentId: intent?.id ?? null,
        payerName: intent?.payerName ?? null,
        amount,
        createdAt: at.now,
      }),
    );
    if (intent?.linkId) await r.deposits.markFixedLinkPaid(intent.linkId);

    // 5. Tell the user.
    await r.outbox.enqueue({
      topic: PAYMENT_RECEIVED_TOPIC,
      key: `deposit:${depositId}`,
      payload: paymentReceivedPayload(owner.userId, depositId, serial, amount, intent?.payerName ?? null),
    });
    await enqueuePush(r, { event: "paid", userId: owner.userId, subjectId: depositId, now: at.now });
    return "credited";
  });
  if (credit.received) await noteReceived(deps, credit.received);
  return status;
}

/** The confirmed `sent`/`completed` send of this transaction, to this owner and address, for exactly this amount. */
const isThisSend = (t: TransferRecord, owner: AddressOwner, amount: Usd): boolean =>
  t.kind === "send" && t.recipientUserId === owner.userId && normalizeAddress("base", t.toAddress) === owner.address && t.amountUsd === amount;

/** Whether the payer address belongs to another Settle user (whose wallet only a send moves money out of). */
async function paidFromSettle(r: Repos, x: ObservedTransfer, owner: AddressOwner): Promise<boolean> {
  const [payer] = await r.deposits.ownersOf("base", [normalizeAddress("base", x.from)]);
  return payer !== undefined && payer.userId !== owner.userId;
}

async function insertReceipt(random: RandomSource, tryInsert: (serial: string) => Promise<boolean>): Promise<string> {
  for (let i = 0; i < SERIAL_ATTEMPTS; i++) {
    const serial = newSerial(random);
    if (await tryInsert(serial)) return serial;
  }
  throw new Error(`No free receipt serial after ${SERIAL_ATTEMPTS} attempts`);
}

const paymentReceivedPayload = (userId: string, depositId: string, serial: string, amount: Usd, payerName: string | null) => ({
  userId,
  depositId,
  serial,
  amount: amount.toString(),
  payerName,
});
