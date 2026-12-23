import { newId, normalizeAddress, type TransferState, type Usd } from "@settle/contracts";
import {
  newSerial,
  settleNetworkCosts,
  transferCompleteEntry,
  transferReleaseEntry,
  transferSentEntry,
  transferTransition,
  userAvailable,
  type TransferEffect,
  type TransferEvent,
} from "@settle/domain";
import type { ChainObserver, Clock, ErrorReporter, Logger, RandomSource, Repos, TransferPatch, TransferRecord, UnitOfWork } from "@settle/ports";
import { payoutHolder, payoutWallet } from "../payouts/applyTransition.js";
import { PAYMENT_SENT_TOPIC } from "./notify.js";
import { enqueuePush } from "../notify/pushQueue.js";

/** What every transfer job needs. `random` draws a receipt serial only when the send's own is taken. */
export type TransferJobDeps = { uow: UnitOfWork; clock: Clock; log: Logger; reporter: ErrorReporter; random: RandomSource };
/** What resolving transfers from the chain needs. */
export type TransferResolveDeps = TransferJobDeps & { observer: ChainObserver };

/**
 * A transfer to raise to a person once the transaction commits: its id and serial only. Without a `kind` it is a
 * review; `fee_absorbed` is an ops alert that Settle paid part of the network fee (D2), with no state change.
 */
export type TransferAlert = { transferId: string; serial: string; kind?: "fee_absorbed" };

/**
 * D2: an absorbed excess above this is more than a buffer setting to tune, so a person looks at the transfer too:
 * `max(10 x buffer, $1.00)`. Strictly above it raises the review flag.
 */
export const FEE_EXCESS_REVIEW_MIN: Usd = 1_000_000n as Usd;
export const feeExcessReviewAbove = (buffer: Usd): Usd => (10n * buffer > FEE_EXCESS_REVIEW_MIN ? ((10n * buffer) as Usd) : FEE_EXCESS_REVIEW_MIN);

export type TransferContext = {
  now: Date;
  /** For the recipient's receipt, written here when the deposit was recorded first. */
  random: RandomSource;
  /** A first `flag_review` adds the transfer here; the caller raises the alerts after its commit. */
  alerts: TransferAlert[];
  /** Columns to store with the transition. */
  patch?: TransferPatch;
};

/**
 * `applied`: the state change, its postings and links are written in the caller's transaction.
 * `unchanged`: nothing to write. `conflict`: the transfer moved since it was read; nothing was written.
 * `refused`: the machine refused a job-local command (`sending_started`, `precheck_failed`) outside `reserved`;
 * nothing was written, and the job must not call the wallet.
 */
export type TransferApplied = { result: "applied" | "unchanged" | "conflict" | "refused"; next: TransferState; effects: TransferEffect[] };

/** A payer name as a receipt shows it: trimmed, at most 60 characters; null when nothing is left. */
export const PAYER_NAME_MAX = 60;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function cleanPayerName(name: string | null | undefined): string | null {
  const trimmed = (name ?? "").trim();
  if (trimmed === "") return null;
  // By grapheme, so a name is never cut inside an emoji or a combining sequence.
  const cut = Array.from(GRAPHEMES.segment(trimmed), (g) => g.segment)
    .slice(0, PAYER_NAME_MAX)
    .join("")
    .trim();
  return cut === "" ? null : cut;
}

/** The sender's display name, as the recipient's receipt carries it. */
export async function senderName(r: Repos, userId: string): Promise<string | null> {
  return cleanPayerName((await r.accounts.getProfile(userId))?.displayName);
}

/** The sender's own Base address (normalised): where every transfer leaves from. Null if the wallet is not there. */
export async function senderAddress(r: Repos, userId: string): Promise<string | null> {
  const w = await payoutWallet(r, userId);
  return w ? normalizeAddress("base", w.baseAddress) : null;
}

/** Alerts a person. Only the transfer id and serial leave: no amounts, names, addresses or hashes. */
export function flagTransferReview(ctx: { log: Logger; reporter: ErrorReporter }, a: TransferAlert): void {
  if (a.kind === "fee_absorbed") {
    ctx.log.error("transfer.fee_absorbed", { transferId: a.transferId, serial: a.serial });
    ctx.reporter.capture(new Error("transfer network fee absorbed"), { transferId: a.transferId, serial: a.serial });
    return;
  }
  ctx.log.error("transfer.needs_review", { transferId: a.transferId, serial: a.serial });
  ctx.reporter.capture(new Error("transfer needs review"), { transferId: a.transferId, serial: a.serial });
}

/** One transaction for transfer work: alerts are raised only once it has committed. */
export async function transferTx<T>(deps: Pick<TransferJobDeps, "uow" | "log" | "reporter">, fn: (r: Repos, alerts: TransferAlert[]) => Promise<T>): Promise<T> {
  let alerts: TransferAlert[] = [];
  const out = await deps.uow.run((r) => {
    alerts = []; // only the attempt that commits counts
    return fn(r, alerts);
  });
  for (const a of alerts) flagTransferReview(deps, a);
  return out;
}

/** The event as a transfer_events row stores it: bigints as decimal strings. */
const eventData = (e: TransferEvent): Record<string, unknown> =>
  Object.fromEntries(Object.entries(e).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));

const hashOf = (e: TransferEvent): string | null => (e.t === "transfer_ok" || e.t === "chain_seen" ? e.txHash : null);

/** The worker topic that tells a person they were paid (recordDeposit's PAYMENT_RECEIVED_TOPIC). */
export const SEND_NOTICE_TOPIC = "notify.payment_received";
const SERIAL_ATTEMPTS = 8;

/**
 * The recipient's receipt for a send (D7): the send's own serial (a random one only if it is taken), the sender's
 * cleaned display name, the request it pays and the send itself; the fixed request is marked paid and the
 * "sent you" notice enqueued with the note. Exactly one per deposit: the caller holds the transaction's lock
 * (`lockTx`) and has checked that the deposit has no receipt. Returns the serial written.
 */
export async function writeSendReceipt(
  r: Repos,
  random: RandomSource,
  d: { depositId: string; userId: string; amount: Usd; now: Date },
  t: TransferRecord,
): Promise<string> {
  const payerName = await senderName(r, t.userId);
  const tryInsert = (serial: string) =>
    r.deposits.insertReceipt({
      id: newId(),
      serial,
      depositId: d.depositId,
      userId: d.userId,
      linkId: t.linkId,
      intentId: null,
      payerName,
      amount: d.amount,
      transferId: t.id,
      createdAt: d.now,
    });
  let serial: string | null = (await tryInsert(t.serial)) ? t.serial : null;
  for (let i = 0; serial === null && i < SERIAL_ATTEMPTS; i++) {
    const s = newSerial(random);
    if (await tryInsert(s)) serial = s;
  }
  if (serial === null) throw new Error(`No free receipt serial after ${SERIAL_ATTEMPTS} attempts`);
  if (t.linkId) await r.deposits.markFixedLinkPaid(t.linkId);
  await r.outbox.enqueue({
    topic: SEND_NOTICE_TOPIC,
    key: `deposit:${d.depositId}`,
    payload: { userId: d.userId, depositId: d.depositId, serial, amount: d.amount.toString(), payerName, note: t.note, via: "send" },
    availableAt: d.now,
  });
  await enqueuePush(r, { event: "received", userId: d.userId, subjectId: d.depositId, now: d.now });
  return serial;
}

/**
 * D7, the send side: the recipient's deposit of this send's transaction (to its `to_address`) points at the send
 * (set once). Recorded first (no receipt yet): its receipt is written now, with the send's serial, name and note
 * (`writeSendReceipt`). Already receipted (by the unexplained-deposit sweep): its name is filled if it has none,
 * and the request is marked paid. Never credits: the deposit observation already did, once. Under the
 * transaction's lock (`lockTx`), so a deposit being recorded at the same moment is either seen here or sees
 * this send (`recordDeposit`). False when there is no such deposit yet, or it is someone else's.
 */
export async function linkSendDeposit(r: Repos, t: TransferRecord, txHash: string, ctx: Pick<TransferContext, "now" | "random">): Promise<boolean> {
  if (t.kind !== "send" || t.recipientUserId === null) return false;
  await r.deposits.lockTx("base", txHash);
  const d = await r.deposits.depositByTx("base", txHash, normalizeAddress("base", t.toAddress));
  if (!d || d.userId !== t.recipientUserId) return false;
  if (d.transferId === null) {
    if (!(await r.deposits.linkTransfer(d.id, t.id))) return false; // a concurrent linker took it first
  } else if (d.transferId !== t.id) {
    return false;
  }
  if (d.status !== "credited" || d.amount === null) return true;
  const receipt = await r.deposits.receiptOf(d.id);
  if (receipt === null) {
    await writeSendReceipt(r, ctx.random, { depositId: d.id, userId: d.userId, amount: d.amount, now: ctx.now }, t);
    return true;
  }
  const name = await senderName(r, t.userId);
  if (name !== null) await r.deposits.fillPayerName(d.id, name);
  if (t.linkId) await r.deposits.markFixedLinkPaid(t.linkId);
  return true;
}

/**
 * Raises a transfer to a person once, with no state change and no money effect (`review_flagged_at` gates it).
 * False if it was already raised, or it moved since it was read.
 */
export async function flagTransferOnce(r: Repos, t: TransferRecord, alerts: TransferAlert[], at: Date, reason: string): Promise<boolean> {
  if (t.reviewFlaggedAt !== null) return false;
  if (!(await r.transfers.advance(t.id, t.stateVersion, { reviewFlaggedAt: at }, { at, data: { t: reason } }))) return false;
  alerts.push({ transferId: t.id, serial: t.serial });
  return true;
}

async function runEffect(r: Repos, t: TransferRecord, effect: TransferEffect, event: TransferEvent, txHash: string | null, ctx: TransferContext): Promise<void> {
  switch (effect) {
    case "post_release":
      await r.ledger.ensureAccount(userAvailable(t.userId), "user_available");
      await r.ledger.post(transferReleaseEntry({ transferId: t.id, userId: t.userId, amount: t.amountUsd, buffer: t.bufferUsd }));
      return;
    case "post_sent":
      // D6: the principal leaves the sender's holder. The recipient is credited by their deposit, never here.
      await r.ledger.post(transferSentEntry({ transferId: t.id, userId: t.userId, holderKey: await payoutHolder(r, t.userId), amount: t.amountUsd }));
      if (txHash !== null) await linkSendDeposit(r, t, txHash, ctx);
      return;
    case "post_complete": {
      if (event.t !== "fee_measured") throw new Error(`transfer ${t.id}: post_complete without a measured fee`);
      await r.ledger.ensureAccount(settleNetworkCosts(), "settle_network_costs");
      await r.ledger.ensureAccount(userAvailable(t.userId), "user_available");
      await r.ledger.post(
        transferCompleteEntry({ transferId: t.id, userId: t.userId, holderKey: await payoutHolder(r, t.userId), buffer: t.bufferUsd, actualFee: event.feeUsd }),
      );
      // It has arrived and its cost is known: the sender's copy. A withdrawal to a crypto wallet has none.
      if (t.kind === "send") await r.outbox.enqueue({ topic: PAYMENT_SENT_TOPIC, key: t.id, payload: { transferId: t.id }, availableAt: ctx.now });
      return;
    }
    case "flag_review":
      return; // raised by the caller of `advance`, once per review
    default: {
      const unreachable: never = effect;
      throw new Error(`unknown transfer effect ${String(unreachable)}`);
    }
  }
}

/**
 * Runs the transfer machine on `t` (as read in this transaction) and, in the caller's transaction, moves it
 * (optimistic on its version), then executes the effects. A lost race writes nothing and returns `conflict`.
 * - A move into `sent` stores the transaction hash the event carries (when the row has none) and `sent_at`;
 *   with a hash, the recipient's deposit is linked (`linkSendDeposit`).
 * - `completed` stores the measured fee and `completed_at`.
 * - Review alerts go out once per flag: only when `review_flagged_at` is null, which is then set. Leaving
 *   `send_unseen` for `sent` clears it, so a later contradiction is raised again. A move into `needs_review`
 *   always alerts (and restamps the flag), even when an earlier flag (`send_unseen`, a sent transaction not
 *   found) is still set: that person was told something else.
 * - Completing with an actual fee above the buffer (D2) raises a `fee_absorbed` alert; an excess above
 *   `max(10 x buffer, $1.00)` also sets the review flag (with its alert). Neither changes the state or the
 *   posting: the money already moved, and the excess stays booked to `settle:network_costs`.
 */
export async function applyTransferTransition(r: Repos, t: TransferRecord, event: TransferEvent, ctx: TransferContext): Promise<TransferApplied> {
  const out = transferTransition(t.state, event);
  if ("conflict" in out) return { result: "refused", next: t.state, effects: [] };
  const { next, effects } = out;
  const patch: TransferPatch = { ...ctx.patch };
  if (next !== t.state) patch.state = next;
  if (next === "sending" && t.sendingAt === null) patch.sendingAt = ctx.now;
  const hash = hashOf(event);
  if (next === "sent" && t.state !== "sent") {
    if (t.sentAt === null) patch.sentAt = ctx.now;
    if (t.txHash === null && hash !== null) patch.txHash = hash;
    if (t.state === "send_unseen") patch.reviewFlaggedAt = null;
  }
  if (next === "send_unseen" && t.state !== "send_unseen") patch.unseenAt = ctx.now;
  if (next === "completed" && t.state !== "completed") {
    if (t.completedAt === null) patch.completedAt = ctx.now;
    if (event.t === "fee_measured") patch.actualFeeUsd = event.feeUsd;
  }
  const entersReview = next === "needs_review" && t.state !== "needs_review";
  const excess = event.t === "fee_measured" && next === "completed" && t.state !== "completed" ? event.feeUsd - t.bufferUsd : 0n;
  const feeReview = excess > feeExcessReviewAbove(t.bufferUsd) && t.reviewFlaggedAt === null;
  const alert = (effects.includes("flag_review") && (t.reviewFlaggedAt === null || entersReview)) || feeReview;
  if (alert) patch.reviewFlaggedAt = ctx.now;
  const writes = Object.values(patch).some((v) => v !== undefined);
  if (!writes && effects.length === 0) return { result: "unchanged", next, effects };
  // A repeated flag on a transfer already raised writes nothing: the person already has it.
  if (!writes && effects.every((e) => e === "flag_review")) return { result: "unchanged", next, effects };

  // The version check comes first: a racer that lost must not have posted anything.
  if (!(await r.transfers.advance(t.id, t.stateVersion, patch, { at: ctx.now, data: eventData(event) }))) {
    return { result: "conflict", next: t.state, effects: [] };
  }
  const txHash = patch.txHash ?? t.txHash;
  for (const effect of effects) await runEffect(r, t, effect, event, txHash, ctx);
  if (excess > 0n) ctx.alerts.push({ transferId: t.id, serial: t.serial, kind: "fee_absorbed" });
  if (alert) ctx.alerts.push({ transferId: t.id, serial: t.serial });
  return { result: "applied", next, effects };
}
