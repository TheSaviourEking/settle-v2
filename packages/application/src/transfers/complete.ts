import { normalizeAddress, usd, type Usd } from "@settle/contracts";
import { normalizeTxHash, REQUIRED_CONFIRMATIONS, type TransferEvent } from "@settle/domain";
import type { ObservedTransfer, TransferRecord } from "@settle/ports";
import { safely } from "../payouts/resolveFunding.js";
import { applyTransferTransition, senderAddress, transferTx, type TransferResolveDeps } from "./applyTransition.js";

/** `skipped`: not a transfer this step resolves, or it moved first. */
export type TransferResolution = "applied" | "unchanged" | "conflict" | "skipped";

const confirmed = (x: ObservedTransfer): boolean => Number.isSafeInteger(x.confirmations) && x.confirmations >= REQUIRED_CONFIRMATIONS.base;

function sameHash(a: string, b: string): boolean {
  try {
    return normalizeTxHash("base", a) === normalizeTxHash("base", b);
  } catch {
    return false;
  }
}

/** One USDC transfer of exactly the amount, from the sender's own address to the destination (D5). */
export function isPrincipal(x: ObservedTransfer, t: Pick<TransferRecord, "amountUsd" | "toAddress">, from: string): boolean {
  return (
    x.chain === "base" &&
    x.asset === "USDC" &&
    x.amount !== null &&
    x.amount === t.amountUsd &&
    normalizeAddress("base", x.from) === from &&
    normalizeAddress("base", x.to) === normalizeAddress("base", t.toAddress)
  );
}

/**
 * What the sent transaction says (D2, §15.8). Waits (null) until the principal has 12 confirmations, or while
 * the transaction cannot be read. With the transaction confirmed and no principal in it: `principal_missing`.
 * Otherwise the actual fee is every other USDC transfer out of the sender's address in that transaction.
 */
export function measure(logs: ObservedTransfer[], t: Pick<TransferRecord, "amountUsd" | "toAddress">, from: string): TransferEvent | null {
  const principal = logs.find((x) => isPrincipal(x, t, from));
  if (!principal) return logs.some(confirmed) ? { t: "principal_missing" } : null;
  if (!confirmed(principal)) return null;
  let fee = 0n;
  for (const x of logs) {
    if (x === principal || x.asset !== "USDC" || x.amount === null) continue;
    if (normalizeAddress("base", x.from) === from) fee += x.amount;
  }
  return { t: "fee_measured", feeUsd: usd(fee) as Usd };
}

/**
 * A `sent` transfer: reads its transaction and completes it with the measured fee (the user pays
 * `min(actual, buffer)`; Settle absorbs any excess), or sends it to review when the principal is missing.
 * Runs whether or not sends are paused.
 */
export async function completeTransfer(deps: TransferResolveDeps, t: TransferRecord): Promise<TransferResolution> {
  if (t.state !== "sent" || t.txHash === null) return "skipped";
  const txHash = t.txHash;
  const from = await deps.uow.run((r) => senderAddress(r, t.userId));
  if (from === null) {
    deps.log.warn("transfer.complete", { transferId: t.id, serial: t.serial, outcome: "no_wallet" });
    return "unchanged";
  }
  const found = await safely(() => deps.observer.transfersInTx("base", txHash), "chain tx");
  if (found.kind !== "ok" || found.value === "not_found") {
    deps.log.info("transfer.complete", { transferId: t.id, serial: t.serial, outcome: found.kind === "ok" ? "not_found" : found.kind });
    return "unchanged";
  }
  const logs = found.value.filter((x) => x.chain === "base" && sameHash(x.txHash, txHash));
  const event = measure(logs, t, from);
  if (!event) return "unchanged";
  const now = deps.clock.now();
  const result = await transferTx(deps, async (r, alerts): Promise<TransferResolution> => {
    const cur = await r.transfers.get(t.id);
    if (!cur || cur.state !== "sent") return "skipped";
    const a = await applyTransferTransition(r, cur, event, { now, alerts });
    return a.result === "refused" ? "skipped" : a.result;
  });
  deps.log.info("transfer.complete", { transferId: t.id, serial: t.serial, event: event.t, result });
  return result;
}
