import { REQUIRED_CONFIRMATIONS } from "@settle/domain";
import type { PayoutRecord } from "@settle/ports";
import { applyTransition, payoutTx } from "./applyTransition.js";
import { FUNDING_UNSEEN, fundsDeposit, safely, type ResolveDeps } from "./resolveFunding.js";

/** How long a payout released as "funding unseen" keeps its deposit address watched. */
export const LATE_WATCH_MS = 7 * 24 * 3_600_000;
/** Bounds one pass's chain reading for one payout (each scan covers up to the observer's block window). */
const LATE_SCANS = 5;

export type LateWatch = "seen" | "unseen" | "unknown" | "conflict" | "skipped";

/**
 * The late funding watch. A payout whose funding transfer answered `unknown`, and that was released
 * because nothing reached the deposit address before the window closed, may still be funded by a late
 * broadcast. If a transfer that would have counted as funding (one confirmed USDC transfer of at least
 * the deposit amount) appears, the payout moves to `returning`: the released amount is taken back from
 * available (`payout:{id}:late_sent`) and a person is alerted. The provider's refund of that deposit then
 * credits available as an ordinary deposit and returns the payout, so the person is credited exactly once.
 *
 * Scans resume where the last pass stopped, rescanning the confirmations window, so a transfer still
 * confirming is read again. Any failed read is no conclusion and changes nothing.
 */
export async function watchLateFunding(deps: ResolveDeps, p: PayoutRecord): Promise<LateWatch> {
  const amount = p.depositAmountUsd;
  const address = p.depositAddress;
  const start = p.lateScanFromBlock ?? p.fundingFromBlock;
  if (p.state !== "failed" || p.failureReason !== FUNDING_UNSEEN || !address || amount === null || start === null) return "skipped";

  const head = await safely(() => deps.observer.head("base"), "chain head");
  if (head.kind !== "ok") return "unknown";
  let from = start;
  let scannedTo: bigint | null = null;
  let seen = false;
  for (let n = 0; n < LATE_SCANS && !seen && from <= head.value; n++) {
    const scan = await safely(() => deps.observer.transfersTo("base", [address], from), "chain scan");
    if (scan.kind !== "ok" || scan.value.scannedTo < from) break;
    seen = scan.value.transfers.some((t) => fundsDeposit(t, amount));
    scannedTo = scan.value.scannedTo;
    from = scannedTo + 1n;
  }

  if (seen) {
    const now = deps.clock.now();
    const result = await payoutTx(deps, async (r, alerts) => {
      const cur = await r.payouts.get(p.id);
      if (!cur || cur.state !== "failed" || cur.failureReason !== FUNDING_UNSEEN) return "skipped" as const;
      return (await applyTransition(r, cur, { t: "late_transfer_seen" }, { now, alerts })).result;
    });
    deps.log.warn("payout.late_funding", { payoutId: p.id, result });
    if (result === "applied") return "seen";
    return result === "conflict" ? "conflict" : "skipped";
  }

  if (scannedTo !== null) {
    // Next pass starts inside the confirmations window: a transfer there may not be confirmed yet.
    const margin = BigInt(REQUIRED_CONFIRMATIONS.base);
    const next = scannedTo + 1n > margin ? scannedTo + 1n - margin : 0n;
    if (next > start) await deps.uow.run((r) => r.payouts.setLateScanFrom(p.id, next));
  }
  return scannedTo === null ? "unknown" : "unseen";
}
