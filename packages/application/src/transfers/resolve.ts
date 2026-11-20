import { normalizeAddress, type RiskSettings, type TransferState } from "@settle/contracts";
import { normalizeTxHash, REQUIRED_CONFIRMATIONS, type TransferEvent } from "@settle/domain";
import type { ObservedTransfer, Repos, TransferCursor, TransferRecord } from "@settle/ports";
import { safely } from "../payouts/resolveFunding.js";
import { applyTransferTransition, senderAddress, transferTx, type TransferResolveDeps } from "./applyTransition.js";
import { completeTransfer, isPrincipal, type TransferResolution } from "./complete.js";

/** D5: a `send_unseen` transfer is watched for late evidence this long after it went there. */
export const SEND_UNSEEN_WATCH_MS = 7 * 24 * 3_600_000;
/** Bounds one transfer's chain reading (each scan covers up to the observer's block window). */
const MAX_SCANS = 20;

/**
 * What the chain says about an unknown transfer, from `from_block` to head:
 * - `seen`: confirmed D5 candidates (oldest first); the caller takes the first no other transfer holds
 * - `absent`: the whole range was read, and nothing matching is there, confirmed or not
 * - `inconclusive`: a read failed, the range was not fully read, or a candidate is still confirming
 */
type Evidence = { kind: "seen"; hashes: string[] } | { kind: "absent" } | { kind: "inconclusive" };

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
 */
async function evidenceFor(deps: TransferResolveDeps, t: TransferRecord, from: string): Promise<Evidence> {
  const fromBlock = t.fromBlock;
  if (fromBlock === null) return { kind: "inconclusive" };
  const head = await safely(() => deps.observer.head("base"), "chain head");
  if (head.kind !== "ok") return { kind: "inconclusive" };
  const to = normalizeAddress("base", t.toAddress);
  const candidates: ObservedTransfer[] = [];
  let next = fromBlock;
  for (let n = 0; n < MAX_SCANS && next <= head.value; n++) {
    const scan = await safely(() => deps.observer.transfersTo("base", [to], next), "chain scan");
    if (scan.kind !== "ok" || scan.value.scannedTo < next) return { kind: "inconclusive" };
    candidates.push(...scan.value.transfers.filter((x) => x.blockNumber >= fromBlock && isPrincipal(x, t, from)));
    next = scan.value.scannedTo + 1n;
  }
  const seen = candidates
    .filter(confirmed)
    .sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1))
    .map((x) => cleanHash(x.txHash))
    .filter((h): h is string => h !== null);
  if (seen.length > 0) return { kind: "seen", hashes: [...new Set(seen)] };
  if (candidates.length > 0 || next <= head.value) return { kind: "inconclusive" };
  return { kind: "absent" };
}

async function riskOf(r: Repos, t: TransferRecord): Promise<RiskSettings> {
  const q = await r.transfers.getQuote(t.userId, t.quoteId);
  if (!q) throw new Error(`transfer ${t.id} has no quote`);
  return (await r.config.atVersion("risk_settings", q.riskVersion)).value;
}

async function apply(deps: TransferResolveDeps, t: TransferRecord, choose: (r: Repos, cur: TransferRecord) => Promise<TransferEvent | null>): Promise<TransferResolution> {
  const now = deps.clock.now();
  return transferTx(deps, async (r, alerts): Promise<TransferResolution> => {
    const cur = await r.transfers.get(t.id);
    if (!cur || cur.state !== t.state) return "skipped";
    const event = await choose(r, cur);
    if (!event) return "unchanged";
    const a = await applyTransferTransition(r, cur, event, { now, alerts });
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
 * reserve held. Never released: the provider could still execute.
 */
export async function resolveUnknownTransfer(deps: TransferResolveDeps, t: TransferRecord): Promise<TransferResolution> {
  if (t.state !== "send_unknown" && t.state !== "send_unseen") return "skipped";
  const now = deps.clock.now();
  if (t.state === "send_unseen" && now.getTime() - t.updatedAt.getTime() > SEND_UNSEEN_WATCH_MS) return "skipped";
  const { from, risk } = await deps.uow.run(async (r) => ({ from: await senderAddress(r, t.userId), risk: await riskOf(r, t) }));
  if (from === null) {
    deps.log.warn("transfer.resolve", { transferId: t.id, serial: t.serial, outcome: "no_wallet" });
    return "unchanged";
  }
  const evidence = await evidenceFor(deps, t, from);
  const pastWindow = now.getTime() > t.createdAt.getTime() + risk.sendResolveSeconds * 1000;
  const result = await apply(deps, t, async (r, cur) => {
    if (evidence.kind === "seen") {
      for (const h of evidence.hashes) {
        const holder = await r.transfers.holderOfHash(h);
        if (holder === null || holder === cur.id) return { t: "chain_seen", txHash: h };
      }
      // Every candidate is another transfer's: no evidence for this one.
    } else if (evidence.kind === "inconclusive") {
      return null;
    }
    return cur.state === "send_unknown" && pastWindow ? { t: "chain_absent_past_window" } : null;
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
 * One pass of the transfer poll, whatever `sendsPaused` says: stale `sending` → `send_unknown`; unknown and
 * unseen transfers resolved from the chain; `sent` transfers completed with the measured fee. Each sweep pages
 * through its states with a cursor, so transfers that never change cannot starve the rest. One transfer's
 * failure is logged (id and serial only) and the pass goes on. Returns whether every step ran without an error.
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
        await sweep.run(deps, t);
      } catch (e) {
        ok = false;
        deps.log.error("transfer.poll", { sweep: sweep.name, transferId: t.id, serial: t.serial, outcome: "error", errorName: errorName(e) }, e);
      }
    }
  }
  return ok;
}
