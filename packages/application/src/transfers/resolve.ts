import { newId, normalizeAddress, type TransferState } from "@settle/contracts";
import { newSerial, normalizeTxHash, REQUIRED_CONFIRMATIONS, type TransferEvent } from "@settle/domain";
import type { ObservedTransfer, Repos, TransferCursor, TransferRecord, UnlinkedSettleDeposit } from "@settle/ports";
import { safely } from "../payouts/resolveFunding.js";
import { applyTransferTransition, SEND_NOTICE_TOPIC, senderAddress, transferTx, type TransferResolveDeps } from "./applyTransition.js";
import { completeTransfer, isPrincipal, riskOf, type TransferResolution } from "./complete.js";
import { enqueuePush } from "../notify/pushQueue.js";

/** D5: a `send_unseen` transfer is watched for late evidence this long after it went there. */
export const SEND_UNSEEN_WATCH_MS = 7 * 24 * 3_600_000;
/**
 * Bounds one transfer's chain reading per pass (each scan covers up to the observer's block window); the scan's
 * cursor is stored as it goes while it has found nothing, so the next pass resumes instead of starting again from
 * `from_block`.
 */
const MAX_SCANS = 5;
/** The rescan overlap below the cursor: the chain's required confirmations, so a reorg cannot hide evidence. */
const OVERLAP = BigInt(REQUIRED_CONFIRMATIONS.base);
/** A Settle-origin deposit no send has linked in this long gets a receipt and goes to a person. */
export const SETTLE_DEPOSIT_WAIT_MS = 7 * 24 * 3_600_000;

/**
 * What the chain says about an unknown transfer, from `from_block` to head:
 * - `seen`: confirmed D5 candidates (oldest first); the caller takes the first no other transfer holds. If every
 *   one is claimed, that is absence only when `settled` (read to head, nothing still confirming)
 * - `absent`: the whole range was read, and nothing matching is there, confirmed or not
 * - `inconclusive`: the range was not fully read, or a candidate is still confirming
 * - `unreadable`: a chain read failed
 *
 * `cursor` is where the scan got to but did not store, because it found candidates (`pending`: some are still
 * confirming). The caller stores it only once every candidate is accounted for (applied, or another transfer's),
 * in the same transaction as its decision: a pass that dies, throws or loses a race before then has stored no
 * cursor past the evidence, so the next pass reads it again.
 */
type Evidence = ({ kind: "seen"; hashes: string[]; settled: boolean } | { kind: "absent" } | { kind: "inconclusive" } | { kind: "unreadable" }) & {
  cursor?: { block: bigint; pending: boolean };
};

const confirmed = (x: ObservedTransfer): boolean => Number.isSafeInteger(x.confirmations) && x.confirmations >= REQUIRED_CONFIRMATIONS.base;

function cleanHash(txHash: string): string | null {
  try {
    return normalizeTxHash("base", txHash);
  } catch {
    return null;
  }
}

/**
 * D5 evidence for `t`: one USDC transfer of exactly `amount`, from the sender's own Base address to `to_address`,
 * in a block at or after `from_block`, with 12 confirmations. Someone else's transfer of the same amount is not
 * evidence. The hash must also not be another transfer's (checked by the caller, in its transaction).
 * Scans from `max(from_block, cursor - 12)` in bounded chunks, storing the cursor after each only until the first
 * candidate: past that, the caller decides (see `Evidence`).
 */
async function evidenceFor(deps: TransferResolveDeps, t: TransferRecord, from: string): Promise<Evidence> {
  const fromBlock = t.fromBlock;
  if (fromBlock === null) return { kind: "inconclusive" };
  const head = await safely(() => deps.observer.head("base"), "chain head");
  if (head.kind !== "ok") return { kind: "unreadable" };
  const to = normalizeAddress("base", t.toAddress);
  const candidates: ObservedTransfer[] = [];
  const resume = t.scanCursorBlock === null ? fromBlock : t.scanCursorBlock - OVERLAP;
  let next = resume > fromBlock ? resume : fromBlock;
  let held: bigint | null = null; // read but not stored: candidates were found
  for (let n = 0; n < MAX_SCANS && next <= head.value; n++) {
    const scan = await safely(() => deps.observer.transfersTo("base", [to], next), "chain scan");
    if (scan.kind !== "ok") return { kind: "unreadable" };
    if (scan.value.scannedTo < next) return { kind: "inconclusive" };
    candidates.push(...scan.value.transfers.filter((x) => x.blockNumber >= fromBlock && isPrincipal(x, t, from)));
    const scannedTo = scan.value.scannedTo;
    if (candidates.length === 0) await deps.uow.run((r) => r.transfers.setScanCursor(t.id, scannedTo));
    else held = scannedTo;
    next = scannedTo + 1n;
  }
  const pending = candidates.some((x) => !confirmed(x));
  const cursor = held === null ? {} : { cursor: { block: held, pending } };
  const seen = candidates
    .filter(confirmed)
    .sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1))
    .map((x) => cleanHash(x.txHash))
    .filter((h): h is string => h !== null);
  // Absence needs the whole range read to head and nothing still confirming.
  const settled = next > head.value && !pending;
  if (seen.length > 0) return { kind: "seen", hashes: [...new Set(seen)], settled, ...cursor };
  return settled ? { kind: "absent", ...cursor } : { kind: "inconclusive", ...cursor };
}

async function apply(deps: TransferResolveDeps, t: TransferRecord, choose: (r: Repos, cur: TransferRecord) => Promise<TransferEvent | null>): Promise<TransferResolution> {
  const now = deps.clock.now();
  return transferTx(deps, async (r, alerts): Promise<TransferResolution> => {
    const cur = await r.transfers.get(t.id);
    if (!cur || cur.state !== t.state) return "skipped";
    const event = await choose(r, cur);
    if (!event) return "unchanged";
    const a = await applyTransferTransition(r, cur, event, { now, alerts, random: deps.random });
    return a.result === "refused" ? "skipped" : a.result;
  });
}

/** A `sending` transfer older than `sendStaleSeconds` (its job died mid-call) becomes `send_unknown`. Never sent again. */
export async function staleTransfer(deps: TransferResolveDeps, t: TransferRecord): Promise<TransferResolution> {
  if (t.state !== "sending") return "skipped";
  const now = deps.clock.now();
  const risk = await deps.uow.run((r) => riskOf(r, t));
  const since = (t.sendingAt ?? t.updatedAt).getTime();
  if (now.getTime() - since <= risk.sendStaleSeconds * 1000) return "unchanged";
  const result = await apply(deps, t, () => Promise.resolve({ t: "stale" }));
  deps.log.info("transfer.stale", { transferId: t.id, serial: t.serial, result });
  return result;
}

/**
 * `send_unknown` and `send_unseen` (the latter for 7 days): chain evidence moves it to `sent`. A `send_unknown`
 * with no evidence past `created_at + sendResolveSeconds`, its scan at head, goes to `send_unseen` with the
 * reserve held. Never released: the provider could still execute. The scan's cursor moves past a candidate only
 * in the transaction that accounts for it.
 */
export async function resolveUnknownTransfer(deps: TransferResolveDeps, t: TransferRecord): Promise<TransferResolution> {
  if (t.state !== "send_unknown" && t.state !== "send_unseen") return "skipped";
  const now = deps.clock.now();
  if (t.state === "send_unseen" && now.getTime() - (t.unseenAt ?? t.updatedAt).getTime() > SEND_UNSEEN_WATCH_MS) return "skipped";
  const { from, risk } = await deps.uow.run(async (r) => ({ from: await senderAddress(r, t.userId), risk: await riskOf(r, t) }));
  if (from === null) {
    deps.log.warn("transfer.resolve", { transferId: t.id, serial: t.serial, outcome: "no_wallet" });
    return "unchanged";
  }
  const evidence = await evidenceFor(deps, t, from);
  if (evidence.kind === "unreadable") {
    deps.log.warn("transfer.resolve", { transferId: t.id, serial: t.serial, outcome: "chain_unreadable" });
    return "unreadable";
  }
  const pastWindow = now.getTime() > t.createdAt.getTime() + risk.sendResolveSeconds * 1000;
  const result = await transferTx(deps, async (r, alerts): Promise<TransferResolution> => {
    const cur = await r.transfers.get(t.id);
    if (!cur || cur.state !== t.state) return "skipped";
    // Every confirmed candidate is another transfer's (or there were none): nothing here is left to apply.
    let accounted = true;
    let event: TransferEvent | null = null;
    if (evidence.kind === "seen") {
      for (const h of evidence.hashes) {
        const holder = await r.transfers.holderOfHash(h);
        if (holder === null || holder === cur.id) {
          event = { t: "chain_seen", txHash: h };
          accounted = false;
          break;
        }
      }
      // Every candidate is another transfer's: no evidence for this one, and absence only once settled.
      if (event === null && evidence.settled && cur.state === "send_unknown" && pastWindow) event = { t: "chain_absent_past_window" };
    } else if (evidence.kind === "absent" && cur.state === "send_unknown" && pastWindow) {
      event = { t: "chain_absent_past_window" };
    }
    let out: TransferResolution = "unchanged";
    if (event) {
      const a = await applyTransferTransition(r, cur, event, { now, alerts, random: deps.random });
      out = a.result === "refused" ? "skipped" : a.result;
    }
    // Only now, in the transaction that accounted for every candidate, may the cursor pass them.
    if (out !== "conflict" && out !== "skipped" && accounted && evidence.cursor && !evidence.cursor.pending) {
      await r.transfers.setScanCursor(cur.id, evidence.cursor.block);
    }
    return out;
  });
  deps.log.info("transfer.resolve", { transferId: t.id, serial: t.serial, evidence: evidence.kind, result });
  return result;
}

export type ResolveTransfersOptions = {
  /** At most this many transfers per sweep per pass. */
  limit: number;
  /** Per-sweep paging state, owned by the caller and kept between passes. */
  cursors: Map<string, TransferCursor>;
};

type Sweep = { name: string; states: readonly TransferState[]; run: (deps: TransferResolveDeps, t: TransferRecord) => Promise<TransferResolution> };

/** `needs_review` is absorbing and never scanned into a ledger effect; `reserved` belongs to its send job. */
const SWEEPS: readonly Sweep[] = [
  { name: "stale", states: ["sending"], run: staleTransfer },
  { name: "unknown", states: ["send_unknown", "send_unseen"], run: resolveUnknownTransfer },
  { name: "sent", states: ["sent"], run: completeTransfer },
];

const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

/**
 * A Settle-origin deposit no send has linked (never guessed). Once no send still on its way to that recipient for
 * that amount could explain it, or after 7 days regardless, it gets an ordinary receipt (random serial, no payer
 * name), the ordinary "paid you" notice, and a person is alerted once (`review_flagged_at` on the deposit). Under
 * the transaction's lock, so a send linking it at the same moment either wins or sees the receipt. True if it
 * was receipted now.
 */
export async function settleUnexplainedDeposit(deps: TransferResolveDeps, d: UnlinkedSettleDeposit): Promise<boolean> {
  const now = deps.clock.now();
  const done = await deps.uow.run(async (r) => {
    await r.deposits.lockTx(d.chain, d.txHash);
    const old = now.getTime() - d.createdAt.getTime() > SETTLE_DEPOSIT_WAIT_MS;
    if (!old && (await r.transfers.sendCouldExplain(d.userId, d.amount))) return false;
    const fresh = await r.deposits.depositByTx(d.chain, d.txHash, d.toAddress);
    if (!fresh || fresh.id !== d.id || fresh.transferId !== null || (await r.deposits.receiptOf(d.id)) !== null) return false;
    if (!(await r.deposits.markDepositReviewFlagged(d.id, now))) return false;
    let serial: string | null = null;
    for (let i = 0; serial === null && i < 8; i++) {
      const s = newSerial(deps.random);
      if (await r.deposits.insertReceipt({ id: newId(), serial: s, depositId: d.id, userId: d.userId, linkId: null, intentId: null, payerName: null, amount: d.amount, createdAt: now })) serial = s;
    }
    if (serial === null) throw new Error("No free receipt serial");
    await r.outbox.enqueue({
      topic: SEND_NOTICE_TOPIC,
      key: `deposit:${d.id}`,
      payload: { userId: d.userId, depositId: d.id, serial, amount: d.amount.toString(), payerName: null },
      availableAt: now,
    });
    await enqueuePush(r, { event: "paid", userId: d.userId, subjectId: d.id, now });
    return true;
  });
  if (done) {
    deps.log.error("deposit.needs_review", { depositId: d.id });
    deps.reporter.capture(new Error("settle-origin deposit needs review"), { depositId: d.id });
  }
  return done;
}

/**
 * One pass of the transfer poll, whatever `sendsPaused` says: stale `sending` → `send_unknown`; unknown and
 * unseen transfers resolved from the chain; `sent` transfers completed with the measured fee. Each sweep pages
 * through its states with a cursor, so transfers that never change cannot starve the rest. One transfer's
 * failure is logged (id and serial only) and the pass goes on. Returns whether every step ran without an error
 * and every chain read succeeded.
 */
export async function resolveTransfers(deps: TransferResolveDeps, opts: ResolveTransfersOptions): Promise<boolean> {
  let ok = true;
  for (const sweep of SWEEPS) {
    let rows: TransferRecord[] = [];
    try {
      rows = await deps.uow.run((r) => r.transfers.listActive(sweep.states, opts.limit, opts.cursors.get(sweep.name)));
    } catch (e) {
      ok = false;
      deps.log.error("transfer.poll", { sweep: sweep.name, outcome: "error", errorName: errorName(e) }, e);
      continue;
    }
    const last = rows.at(-1);
    if (last && rows.length === opts.limit) opts.cursors.set(sweep.name, { updatedAt: last.updatedAt, id: last.id });
    else opts.cursors.delete(sweep.name);
    for (const t of rows) {
      try {
        // A chain read failure decided nothing: the pass is not healthy, so the heartbeat can go stale.
        if ((await sweep.run(deps, t)) === "unreadable") ok = false;
      } catch (e) {
        ok = false;
        deps.log.error("transfer.poll", { sweep: sweep.name, transferId: t.id, serial: t.serial, outcome: "error", errorName: errorName(e) }, e);
      }
    }
  }
  // Last, after every send has had its chance to link its deposit in this pass. Flagged rows leave the list.
  let unlinked: UnlinkedSettleDeposit[] = [];
  try {
    unlinked = await deps.uow.run((r) => r.deposits.listUnlinkedSettleDeposits(opts.limit));
  } catch (e) {
    ok = false;
    deps.log.error("transfer.poll", { sweep: "settle_deposits", outcome: "error", errorName: errorName(e) }, e);
  }
  for (const d of unlinked) {
    try {
      await settleUnexplainedDeposit(deps, d);
    } catch (e) {
      ok = false;
      deps.log.error("transfer.poll", { sweep: "settle_deposits", depositId: d.id, outcome: "error", errorName: errorName(e) }, e);
    }
  }
  return ok;
}
