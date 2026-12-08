import { normalizeAddress, usd, type RiskSettings, type Usd } from "@settle/contracts";
import { normalizeTxHash, REQUIRED_CONFIRMATIONS, type TransferEvent } from "@settle/domain";
import type { ObservedTransfer, Repos, TransferRecord, TxReceipt } from "@settle/ports";
import { safely } from "../payouts/resolveFunding.js";
import { applyTransferTransition, flagTransferOnce, senderAddress, transferTx, type TransferResolveDeps } from "./applyTransition.js";

/**
 * `skipped`: not a transfer this step resolves, or it moved first. `unreadable`: the chain could not be read, so
 * nothing was decided; logged at warn, and the poll reports the pass as failed (its heartbeat can go stale).
 */
export type TransferResolution = "applied" | "unchanged" | "conflict" | "skipped" | "unreadable";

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
 * What the sent transaction says (D2, §15.8), once its receipt has 12 confirmations (null: wait).
 * - Reverted, or no principal in it: `principal_missing` (the ledger says the money left; a person decides).
 * - Otherwise the actual fee: every other USDC transfer out of the sender's address in that transaction.
 */
export function measure(receipt: TxReceipt, logs: ObservedTransfer[], t: Pick<TransferRecord, "amountUsd" | "toAddress">, from: string): TransferEvent | null {
  if (!(Number.isSafeInteger(receipt.confirmations) && receipt.confirmations >= REQUIRED_CONFIRMATIONS.base)) return null;
  if (receipt.status === "reverted") return { t: "principal_missing" };
  const principal = logs.find((x) => isPrincipal(x, t, from));
  if (!principal) return { t: "principal_missing" };
  let fee = 0n;
  for (const x of logs) {
    if (x === principal || x.asset !== "USDC" || x.amount === null) continue;
    if (normalizeAddress("base", x.from) === from) fee += x.amount;
  }
  return { t: "fee_measured", feeUsd: usd(fee) as Usd };
}

/**
 * A `sent` transfer: reads its transaction's receipt and logs and completes it with the measured fee (the user
 * pays `min(actual, buffer)`; Settle absorbs any excess), or sends it to review when the receipt is confirmed but
 * the principal is not in it (a reverted transaction has no logs at all). A transaction still not found
 * `sendResolveSeconds` after `sent_at` is raised to a person once, with no state change. Runs whether or not
 * sends are paused.
 */
export async function completeTransfer(deps: TransferResolveDeps, t: TransferRecord): Promise<TransferResolution> {
  if (t.state !== "sent" || t.txHash === null) return "skipped";
  const txHash = t.txHash;
  const { from, risk } = await deps.uow.run(async (r) => ({ from: await senderAddress(r, t.userId), risk: await riskOf(r, t) }));
  if (from === null) {
    deps.log.warn("transfer.complete", { transferId: t.id, serial: t.serial, outcome: "no_wallet" });
    return "unchanged";
  }
  const unreadable = (): TransferResolution => {
    deps.log.warn("transfer.complete", { transferId: t.id, serial: t.serial, outcome: "chain_unreadable" });
    return "unreadable";
  };
  const receipt = await safely(() => deps.observer.txReceipt("base", txHash), "chain receipt");
  if (receipt.kind !== "ok") return unreadable();
  const now = deps.clock.now();
  if (receipt.value === "not_found") {
    const since = (t.sentAt ?? t.updatedAt).getTime();
    if (now.getTime() <= since + risk.sendResolveSeconds * 1000 || t.reviewFlaggedAt !== null) return "unchanged";
    const flagged = await transferTx(deps, async (r, alerts) => {
      const cur = await r.transfers.get(t.id);
      return cur !== null && cur.state === "sent" && (await flagTransferOnce(r, cur, alerts, now, "sent_tx_not_found"));
    });
    deps.log.warn("transfer.complete", { transferId: t.id, serial: t.serial, outcome: "tx_not_found", flagged });
    return flagged ? "applied" : "unchanged";
  }
  const rec = receipt.value;
  const found = await safely(() => deps.observer.transfersInTx("base", txHash), "chain tx");
  if (found.kind !== "ok") return unreadable();
  const logs = found.value === "not_found" ? [] : found.value.filter((x) => x.chain === "base" && sameHash(x.txHash, txHash));
  // A receipt with logs we could not read yet is not "no principal": only a confirmed, readable answer decides.
  if (found.value === "not_found" && rec.status === "success") return "unchanged";
  const event = measure(rec, logs, t, from);
  if (!event) return "unchanged";
  const result = await transferTx(deps, async (r, alerts): Promise<TransferResolution> => {
    const cur = await r.transfers.get(t.id);
    if (!cur || cur.state !== "sent") return "skipped";
    const a = await applyTransferTransition(r, cur, event, { now, alerts, random: deps.random });
    return a.result === "refused" ? "skipped" : a.result;
  });
  deps.log.info("transfer.complete", { transferId: t.id, serial: t.serial, event: event.t, result });
  return result;
}

/** The risk settings the transfer's quote was decided under. */
export async function riskOf(r: Repos, t: TransferRecord): Promise<RiskSettings> {
  const q = await r.transfers.getQuote(t.userId, t.quoteId);
  if (!q) throw new Error(`transfer ${t.id} has no quote`);
  return (await r.config.atVersion("risk_settings", q.riskVersion)).value;
}
