import type { Outcome, Usd } from "@settle/contracts";
import { REQUIRED_CONFIRMATIONS, type MoneyOutBlock } from "@settle/domain";
import type { ChainObserver, WalletProvider } from "@settle/ports";
import { applyTransition, payoutTx, payoutWallet, postNetworkCost, type PayoutJobDeps } from "./applyTransition.js";
import { logHeld } from "./held.js";
import { blockOf, CONFLICT_DEFER_MS, heldDeferMs, type JobStep } from "./initiate.js";
import { TRANSFER_REJECTED } from "./resolveFunding.js";

export type FundDeps = PayoutJobDeps & { wallet: WalletProvider; observer: ChainObserver };

/** When the chain head cannot be read, nothing is committed: look again after this long. */
export const HEAD_DEFER_MS = 5_000;
/**
 * A deposit address this close to its expiry is never funded: the transfer could land after the provider
 * stopped watching it. The payout stays `initiated` and the poll releases it once the window has closed.
 */
export const FUND_EXPIRY_MARGIN_MS = 5 * 60_000;
const tooLate = (p: { depositExpiresAt: Date | null }, now: Date): boolean =>
  p.depositExpiresAt === null || now.getTime() >= p.depositExpiresAt.getTime() - FUND_EXPIRY_MARGIN_MS;
const RACE_TRIES = 5;

type Transfer = Outcome<{ providerRef: string | null; txHash: string | null; feeUsd: Usd | null }>;
type Started =
  | { go: true; providerAccountId: string; to: string; amount: Usd }
  | { go: false; conflict: boolean }
  | { go: false; held: NonNullable<MoneyOutBlock>; ms: number };

/**
 * Step 1: `initiated` → `funding`, with the block the chain scan for this transfer starts from, committed
 * before any money moves. Only a caller whose optimistic advance wins may transfer: a duplicate job, a
 * racer that lost, a payout in any other state, or a deposit at or within `FUND_EXPIRY_MARGIN_MS` of its
 * expiry (checked against the time read here, after the chain head) does nothing.
 *
 * D9: here the money leaves, so a frozen or locked account is held here too, read in the same transaction as
 * the advance. Held, it waits `heldDeferMs`, but never past the last moment the deposit can still be funded:
 * a block that outlasts the window leaves the payout `initiated`, and the poll releases it once the window closes.
 */
async function startFunding(deps: FundDeps, payoutId: string, fromBlock: bigint): Promise<Started> {
  const now = deps.clock.now();
  return payoutTx(deps, async (r, alerts): Promise<Started> => {
    const p = await r.payouts.get(payoutId);
    if (!p || p.state !== "initiated" || p.fundingMode !== "deposit_address") return { go: false, conflict: false };
    if (!p.depositAddress || p.depositAmountUsd === null) throw new Error(`initiated payout ${payoutId} has no deposit to fund`);
    if (tooLate(p, now)) {
      deps.log.warn("payout.fund", { payoutId, outcome: "deposit_expiring" });
      return { go: false, conflict: false };
    }
    const block = await blockOf(r, p.userId, now);
    if (block) {
      const lastChance = (p.depositExpiresAt?.getTime() ?? 0) - FUND_EXPIRY_MARGIN_MS - now.getTime();
      return { go: false, held: block, ms: Math.max(1, Math.min(heldDeferMs(block, now), lastChance)) };
    }
    const wallet = await payoutWallet(r, p.userId);
    if (!wallet) throw new Error(`payout ${payoutId} has no wallet to fund from`);
    const a = await applyTransition(r, p, { t: "funding_started" }, { now, alerts, patch: { fundingFromBlock: fromBlock } });
    if (a.result === "applied" && a.next === "funding") {
      return { go: true, providerAccountId: wallet.providerAccountId, to: p.depositAddress, amount: p.depositAmountUsd };
    }
    return { go: false, conflict: a.result === "conflict" };
  });
}

/**
 * Step 3: records what the transfer answered, whatever the payout's state is by now (the machine decides;
 * a late answer that contradicts the state goes to review). Retried here on a lost race, never by
 * re-running the job: the job must not reach the transfer again.
 */
async function recordTransfer(deps: FundDeps, payoutId: string, out: Transfer): Promise<void> {
  for (let tries = 0; tries < RACE_TRIES; tries++) {
    const now = deps.clock.now();
    const result = await payoutTx(deps, async (r, alerts) => {
      const p = await r.payouts.get(payoutId);
      if (!p) throw new Error(`payout ${payoutId} vanished after funding`);
      const patch =
        out.kind === "ok"
          ? { transferRef: out.value.providerRef, transferTxHash: out.value.txHash }
          : out.kind === "rejected" && p.state === "funding"
            ? { failureReason: `${TRANSFER_REJECTED}${out.code}` }
            : {};
      const a = await applyTransition(r, p, { t: "transfer", result: out.kind }, { now, alerts, patch });
      if (a.result !== "conflict" && out.kind === "ok" && out.value.feeUsd !== null) await postNetworkCost(r, p, out.value.feeUsd);
      return a.result;
    });
    if (result !== "conflict") return;
  }
  // Left in `funding` (or wherever it is): the stale sweep and the chain resolve it. Never a second transfer.
  deps.log.error("payout.fund_unrecorded", { payoutId, outcome: out.kind });
}

/**
 * `payout.fund` (maxAttempts 1, D5): moves the payout to `funding` and commits, then sends the deposit,
 * then records the answer. A deposit too close to its expiry, or of a frozen or locked account (D9), is left
 * `initiated`, never funded; a held one defers (a defer spends no attempt). A crash
 * after the commit leaves it in `funding` for `resolveFunding`; nothing here ever sends twice.
 */
export async function fundPayout(deps: FundDeps, payoutId: string): Promise<JobStep> {
  const current = await deps.uow.run((r) => r.payouts.get(payoutId));
  if (!current || current.state !== "initiated") return { do: "done" };
  if (current.fundingMode === "deposit_address" && tooLate(current, deps.clock.now())) {
    deps.log.warn("payout.fund", { payoutId, outcome: "deposit_expiring" });
    return { do: "done" };
  }

  let head: Outcome<bigint>;
  try {
    head = await deps.observer.head("base");
  } catch {
    head = { kind: "unknown", evidence: "chain head read threw" };
  }
  if (head.kind !== "ok") {
    deps.log.warn("payout.fund", { payoutId, outcome: "no_chain_head" });
    return { do: "defer", ms: HEAD_DEFER_MS };
  }
  // A margin below the head, so a reorg of the latest blocks cannot hide the transfer from the scan.
  const margin = BigInt(REQUIRED_CONFIRMATIONS.base);
  const fromBlock = head.value > margin ? head.value - margin : 0n;

  let started: Started = { go: false, conflict: true };
  for (let tries = 0; tries < RACE_TRIES && !started.go && "conflict" in started && started.conflict; tries++) {
    started = await startFunding(deps, payoutId, fromBlock);
  }
  if (!started.go) {
    if ("held" in started) {
      logHeld(deps.log, "payout.fund_held", payoutId, { payoutId, block: started.held.code });
      return { do: "defer", ms: started.ms };
    }
    return started.conflict ? { do: "defer", ms: CONFLICT_DEFER_MS } : { do: "done" };
  }

  // Committed: from here a crash leaves `funding`, and only the sweep moves it on.
  const out = await deps.wallet.transfer({ providerAccountId: started.providerAccountId, to: started.to, asset: "base:usdc", amount: started.amount });
  deps.log.info("payout.fund", { payoutId, outcome: out.kind });
  await recordTransfer(deps, payoutId, out);
  return { do: "done" };
}

/**
 * A `payout.fund` that died (it threw or timed out; it is never retried). If the payout is still
 * `initiated` nothing was committed and nothing was sent: a person is alerted once (the `review_flagged`
 * marker, so the 48 h stuck sweep does not alert again), after the commit, with no state or money change.
 * The poll still releases it once its deposit window has closed. A payout that reached `funding` is left
 * to the stale sweep.
 */
export async function fundPayoutDead(deps: PayoutJobDeps, payoutId: string): Promise<void> {
  const now = deps.clock.now();
  await payoutTx(deps, async (r, alerts) => {
    const p = await r.payouts.get(payoutId);
    if (!p || p.state !== "initiated") return;
    if (await r.payouts.markReviewFlagged(p.id, "initiated", now)) alerts.push(p.id);
  });
}
