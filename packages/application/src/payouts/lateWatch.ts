import { normalizeAddress } from "@settle/contracts";
import { REQUIRED_CONFIRMATIONS } from "@settle/domain";
import type { FailureReasons, ObservedTransfer, PayoutRecord } from "@settle/ports";
import { applyTransition, payoutTx, payoutWallet } from "./applyTransition.js";
import { FUNDING_UNSEEN, fundsDeposit, safely, TRANSFER_REJECTED, type ResolveDeps } from "./resolveFunding.js";

/**
 * The releases the late watch keeps looking at: a transfer was attempted, and either nothing was seen by
 * the time the window closed (`funding_unseen`) or the provider refused it (`transfer_rejected:<code>`).
 */
export const LATE_WATCHED: FailureReasons = { exact: [FUNDING_UNSEEN], prefixes: [TRANSFER_REJECTED] };
const isLateWatched = (p: PayoutRecord): boolean =>
  p.state === "failed" &&
  p.failureReason !== null &&
  (LATE_WATCHED.exact.includes(p.failureReason) || LATE_WATCHED.prefixes.some((x) => p.failureReason?.startsWith(x) === true));

/** How long a released payout (`LATE_WATCHED`) keeps its deposit address watched. */
export const LATE_WATCH_MS = 7 * 24 * 3_600_000;
/** How many watched payouts one pass reads (the poll pages through them with a cursor). */
export const LATE_WATCH_BATCH = 200;
/** Bounds one pass's chain reading (each scan covers up to the observer's block window, for every address). */
const LATE_SCANS = 5;

export type LateWatchResult = { scanned: number; seen: number; ok: boolean };

type Watched = { p: PayoutRecord; address: string; amount: bigint; start: bigint; wallet: string };

/** One that would have counted as our funding: from the user's own wallet, to the deposit address, in full, confirmed, after funding began. */
const isLateFunding = (t: ObservedTransfer, w: Watched): boolean =>
  normalizeAddress("base", t.to) === w.address &&
  normalizeAddress("base", t.from) === w.wallet &&
  w.p.fundingFromBlock !== null &&
  t.blockNumber >= w.p.fundingFromBlock &&
  fundsDeposit(t, w.amount);

/**
 * The late funding watch, for a page of released payouts whose funding transfer was attempted
 * (`LATE_WATCHED`): it answered `unknown` and nothing reached the deposit address before the window
 * closed, or the provider refused it. A late broadcast, or a refusal that was wrong, may still fund them.
 * One chain scan covers every deposit address in the page (the observer batches the addresses), from the
 * lowest cursor, so every watched payout is read on every pass of its page.
 *
 * A transfer from the user's own Base wallet that would have counted as funding (one confirmed USDC
 * transfer of at least the deposit amount) moves the payout to `returning`: the released amount is taken
 * back from available (`payout:{id}:late_sent`) and a person is alerted. The provider's refund then credits
 * available and returns the payout (or, if it already landed, is taken as the refund at once), so the
 * person is credited exactly once.
 *
 * Cursors move to the end of what was read, less the confirmations window, so a transfer still confirming
 * is read again. A failed read is no conclusion and changes nothing. A payout whose own work throws is
 * logged (`payout.late_watch`) and the rest of the page is still applied; the result is then not ok.
 */
export async function watchLateFunding(deps: ResolveDeps, payouts: readonly PayoutRecord[]): Promise<LateWatchResult> {
  const candidates = payouts.filter(isLateWatched);
  const watched: Watched[] = await deps.uow.run(async (r) => {
    const out: Watched[] = [];
    for (const p of candidates) {
      const start = p.lateScanFromBlock ?? p.fundingFromBlock;
      const wallet = await payoutWallet(r, p.userId);
      if (!p.depositAddress || p.depositAmountUsd === null || start === null || !wallet) continue;
      out.push({ p, address: normalizeAddress("base", p.depositAddress), amount: p.depositAmountUsd, start, wallet: normalizeAddress("base", wallet.baseAddress) });
    }
    return out;
  });
  if (watched.length === 0) return { scanned: 0, seen: 0, ok: true };

  const head = await safely(() => deps.observer.head("base"), "chain head");
  if (head.kind !== "ok") return { scanned: 0, seen: 0, ok: false };
  const addresses = [...new Set(watched.map((w) => w.address))];
  let from = watched.reduce((min, w) => (w.start < min ? w.start : min), watched[0]?.start ?? 0n);
  let scannedTo: bigint | null = null;
  const transfers: ObservedTransfer[] = [];
  let ok = true;
  for (let n = 0; n < LATE_SCANS && from <= head.value; n++) {
    const scan = await safely(() => deps.observer.transfersTo("base", addresses, from), "chain scan");
    if (scan.kind !== "ok" || scan.value.scannedTo < from) {
      ok = false;
      break;
    }
    transfers.push(...scan.value.transfers);
    scannedTo = scan.value.scannedTo;
    from = scannedTo + 1n;
  }

  let seen = 0;
  const margin = BigInt(REQUIRED_CONFIRMATIONS.base);
  const next = scannedTo === null ? null : scannedTo + 1n > margin ? scannedTo + 1n - margin : 0n;
  // Each payout on its own: one that fails is logged (its cursor is not moved) and the rest go on.
  for (const w of watched) {
    try {
      if (transfers.some((t) => isLateFunding(t, w))) {
        const now = deps.clock.now();
        const result = await payoutTx(deps, async (r, alerts) => {
          const cur = await r.payouts.get(w.p.id);
          if (!cur || !isLateWatched(cur)) return "skipped" as const;
          return (await applyTransition(r, cur, { t: "late_transfer_seen" }, { now, alerts })).result;
        });
        deps.log.warn("payout.late_funding", { payoutId: w.p.id, result });
        if (result === "applied") seen++;
        else if (result === "conflict") ok = false; // looked at again next pass: its cursor is not moved
        continue;
      }
      if (next !== null && next > w.start) await deps.uow.run((r) => r.payouts.setLateScanFrom(w.p.id, next));
    } catch (e) {
      ok = false;
      deps.log.error("payout.late_watch", { payoutId: w.p.id, outcome: "error", errorName: e instanceof Error ? e.name : "Error" });
    }
  }
  return { scanned: watched.length, seen, ok };
}
