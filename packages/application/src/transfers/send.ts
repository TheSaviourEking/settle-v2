import { normalizeAddress, type Outcome, type Usd } from "@settle/contracts";
import { normalizeTxHash, type MoneyOutBlock, type TransferEvent } from "@settle/domain";
import type { ChainObserver, TransferPatch, WalletProvider } from "@settle/ports";
import { payoutWallet } from "../payouts/applyTransition.js";
import { blockOf, CONFLICT_DEFER_MS, heldDeferMs, PAUSED_DEFER_MS, type JobStep } from "../payouts/initiate.js";
import { HEAD_DEFER_MS } from "../payouts/fund.js";
import { logHeld } from "../payouts/held.js";
import { safely } from "../payouts/resolveFunding.js";
import { applyTransferTransition, transferTx, type TransferJobDeps } from "./applyTransition.js";

export type SendTransferDeps = TransferJobDeps & { wallet: WalletProvider; observer: ChainObserver };

type TransferAnswer = Outcome<{ providerRef: string | null; txHash: string | null; feeUsd: Usd | null }>;

const DONE: JobStep = { do: "done" };
/** Recording the answer retries only the record, never the call. */
const RECORD_TRIES = 5;

function cleanHash(txHash: string | null): string | null {
  if (txHash === null) return null;
  try {
    return normalizeTxHash("base", txHash);
  } catch {
    return null;
  }
}

/**
 * Records the wallet's answer. Only this transaction is retried on a lost race: the call is never repeated.
 * A hash another transfer already holds is not this transfer's evidence: it is recorded as an ok without a
 * hash (proves nothing; the chain decides).
 */
async function record(deps: SendTransferDeps, transferId: string, out: TransferAnswer): Promise<void> {
  for (let tries = 0; tries < RECORD_TRIES; tries++) {
    const now = deps.clock.now();
    const result = await transferTx(deps, async (r, alerts) => {
      const t = await r.transfers.get(transferId);
      if (!t) return "unchanged" as const;
      let event: TransferEvent;
      const patch: TransferPatch = {};
      if (out.kind === "ok") {
        let txHash = cleanHash(out.value.txHash);
        if (txHash !== null) {
          const holder = await r.transfers.holderOfHash(txHash);
          if (holder !== null && holder !== t.id) {
            deps.log.warn("transfer.send_hash_taken", { transferId: t.id, serial: t.serial });
            txHash = null;
          }
        }
        event = { t: "transfer_ok", txHash };
        if (out.value.providerRef !== null) patch.providerRef = out.value.providerRef;
        if (out.value.feeUsd !== null) patch.reportedFeeUsd = out.value.feeUsd;
      } else if (out.kind === "rejected") {
        event = { t: "transfer_rejected", code: out.code };
        patch.failureReason = `transfer_rejected:${out.code}`;
      } else {
        event = { t: "transfer_unknown" };
      }
      return (await applyTransferTransition(r, t, event, { now, alerts, patch, random: deps.random })).result;
    });
    if (result !== "conflict") return;
  }
  // The answer is lost; the stale sweep moves the transfer to send_unknown and the chain resolves it.
  throw new Error(`transfer ${transferId} kept moving while its answer was recorded`);
}

/**
 * `transfer.send` (`maxAttempts: 1`, D4): the one `WalletProvider.transfer` call, never repeated.
 * 1. Paused (`sendsPaused`, D14): defer. Only this call waits; resolution goes on. The sender frozen or locked since
 *    the confirm (D9): defer (`heldDeferMs`), checked again under the `sending` commit; the reserve stays.
 * 2. Reads the chain head, then commits `reserved → sending` with `from_block`. A lost race, a transfer no
 *    longer `reserved`, or one a person owns (`review_flagged_at` set by a dead job) does nothing. No sender wallet: `precheck_failed` (nothing was sent; reserve released).
 * 3. Calls the wallet, from the sender's account to `to_address` (a send or a withdrawal alike).
 * 4. Records `transfer_ok`, `transfer_rejected` or `transfer_unknown`.
 */
export async function sendTransfer(deps: SendTransferDeps, transferId: string): Promise<JobStep> {
  const now = deps.clock.now();
  const pre = await deps.uow.run(async (r) => {
    const t = await r.transfers.get(transferId);
    // Flagged by a dead job: a person owns it now, and it is never sent.
    if (!t || t.state !== "reserved" || t.reviewFlaggedAt !== null) return null;
    if ((await r.config.effective("feature_flags", now)).value.sendsPaused) return "paused" as const;
    const block = await blockOf(r, t.userId, now);
    if (block) return { held: block, t };
    return { t, wallet: await payoutWallet(r, t.userId) };
  });
  if (pre === null) return DONE;
  if (pre === "paused") return { do: "defer", ms: PAUSED_DEFER_MS };
  const held = (block: NonNullable<MoneyOutBlock>, at: Date): JobStep => {
    logHeld(deps.log, "transfer.send_held", transferId, { transferId, serial: pre.t.serial, block: block.code });
    return { do: "defer", ms: heldDeferMs(block, at) };
  };
  if ("held" in pre) return held(pre.held, now);
  const { t, wallet } = pre;

  if (!wallet) {
    deps.log.warn("transfer.send", { transferId, serial: t.serial, outcome: "no_wallet" });
    const applied = await transferTx(deps, async (r, alerts) => {
      const cur = await r.transfers.get(transferId);
      if (!cur || cur.state !== "reserved") return null;
      return applyTransferTransition(r, cur, { t: "precheck_failed", reason: "wallet_unavailable" }, { now, alerts, random: deps.random, patch: { failureReason: "wallet_unavailable" } });
    });
    return applied?.result === "conflict" ? { do: "defer", ms: CONFLICT_DEFER_MS } : DONE;
  }

  const head = await safely(() => deps.observer.head("base"), "chain head");
  if (head.kind !== "ok") {
    deps.log.warn("transfer.send", { transferId, serial: t.serial, outcome: "no_chain_head" });
    return { do: "defer", ms: HEAD_DEFER_MS }; // nothing committed: safe to look again
  }

  // D4: committed before the call. Whoever wins this advance is the only caller of `transfer`.
  const startAt = deps.clock.now();
  const started = await transferTx(deps, async (r, alerts) => {
    const cur = await r.transfers.get(transferId);
    // Re-checked under the row's version: a dead handler may have flagged it while this run was abandoned.
    if (!cur || cur.state !== "reserved" || cur.reviewFlaggedAt !== null) return false;
    // A freeze or lock that landed since the pre-check still holds it: the money has not moved yet.
    const block = await blockOf(r, cur.userId, startAt);
    if (block) return block;
    const a = await applyTransferTransition(r, cur, { t: "sending_started", fromBlock: head.value }, { now: startAt, alerts, random: deps.random, patch: { fromBlock: head.value } });
    return a.result === "applied";
  });
  if (started !== true && started !== false) return held(started, startAt);
  if (!started) {
    deps.log.info("transfer.send", { transferId, serial: t.serial, outcome: "not_started" });
    return DONE;
  }

  let out: TransferAnswer;
  try {
    out = await deps.wallet.transfer({ providerAccountId: wallet.providerAccountId, to: normalizeAddress("base", t.toAddress), asset: "base:usdc", amount: t.amountUsd });
  } catch {
    out = { kind: "unknown", evidence: "wallet transfer threw" };
  }
  // The refusal code is stored as failure_reason, never logged (ids and serial only).
  deps.log.info("transfer.send", { transferId, serial: t.serial, outcome: out.kind });
  await record(deps, transferId, out);
  return DONE;
}

/**
 * A `transfer.send` that died. Still `reserved` (the call was never made): a person is alerted once
 * (`review_flagged_at`), and the reserve stays held. A `sending` transfer is left to the stale sweep.
 */
export async function sendTransferDead(deps: TransferJobDeps, transferId: string): Promise<void> {
  for (let tries = 0; tries < 3; tries++) {
    const now = deps.clock.now();
    const result = await transferTx(deps, async (r, alerts) => {
      const t = await r.transfers.get(transferId);
      if (!t || t.state !== "reserved" || t.reviewFlaggedAt !== null) return "done" as const;
      if (!(await r.transfers.advance(t.id, t.stateVersion, { reviewFlaggedAt: now }, { at: now, data: { t: "send_job_dead" } }))) return "conflict" as const;
      alerts.push({ transferId: t.id, serial: t.serial });
      return "done" as const;
    });
    if (result === "done") return;
  }
  throw new Error(`transfer ${transferId} kept moving while its dead send was being flagged`);
}
