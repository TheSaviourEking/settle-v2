import { normalizeAddress, type Outcome } from "@settle/contracts";
import { moneyOutBlock, type MoneyOutBlock, type PayoutEvent } from "@settle/domain";
import { OUTBOX_MAX_DEFER_MS, type OfframpProvider, type OfframpView, type PayoutPatch, type PayoutRecord, type Repos } from "@settle/ports";
import { applyTransition, payoutTx, payoutWallet, type PayoutJobDeps } from "./applyTransition.js";
import { logHeld } from "./held.js";

export type InitiateDeps = PayoutJobDeps & { offramp: OfframpProvider; feeRecipient: string };

/** What the job runner does next. `retry` counts an attempt and backs off. */
export type JobStep = { do: "done" } | { do: "defer"; ms: number } | { do: "retry"; reason: string };

const DONE: JobStep = { do: "done" };
/** D15: while cash-outs are paused, a queued initiate waits this long before looking again. */
export const PAUSED_DEFER_MS = 60_000;
/**
 * The port's code for a refusal of our own credentials (any provider): never a definitive answer.
 * A definitive decline is PAYOUT_DECLINED, which gives up like any other rejection.
 */
const AUTH_REFUSED = "PROVIDER_REJECTED";
/** A lost optimistic race: look again shortly. */
export const CONFLICT_DEFER_MS = 1_000;

/**
 * D9: how long a reserved payout or transfer of a frozen or locked account waits before looking again. A lock
 * with an end waits until it, at most the outbox's longest defer (a longer lock defers again); a freeze, or a lock
 * with no valid end, on the paused backoff. Nothing is released: the money stays reserved, and ops decides on a
 * frozen account.
 */
export function heldDeferMs(block: NonNullable<MoneyOutBlock>, now: Date): number {
  if (block.code === "MONEY_OUT_LOCKED" && block.unlockAt !== null) {
    const ms = block.unlockAt.getTime() - now.getTime();
    if (Number.isFinite(ms)) return Math.min(Math.max(ms, CONFLICT_DEFER_MS), OUTBOX_MAX_DEFER_MS);
  }
  return PAUSED_DEFER_MS;
}

/** The money-out block on `userId` now, if any (D9). */
export async function blockOf(r: Repos, userId: string, now: Date): Promise<MoneyOutBlock> {
  const profile = await r.accounts.getCashoutProfile(userId);
  return profile ? moneyOutBlock(profile, now) : null;
}

/**
 * The provider pays at least the quoted naira, less the drift tolerance:
 * `ngnOut * 10000 >= ngnNet * (10000 - driftToleranceBps)`.
 */
export const driftOk = (ngnOut: bigint, ngnNet: bigint, toleranceBps: number): boolean => ngnOut * 10_000n >= ngnNet * BigInt(10_000 - toleranceBps);

async function settle(deps: InitiateDeps, payoutId: string, event: PayoutEvent, patch: PayoutPatch): Promise<JobStep> {
  const now = deps.clock.now();
  const applied = await payoutTx(deps, async (r, alerts) => {
    const p = await r.payouts.get(payoutId);
    if (!p || p.state !== "reserved") return null;
    return applyTransition(r, p, event, { now, alerts, patch });
  });
  return applied?.result === "conflict" ? { do: "defer", ms: CONFLICT_DEFER_MS } : DONE;
}

/** What the provider answered, turned into the payout's transition. */
function fromView(p: PayoutRecord, view: OfframpView, toleranceBps: number, now: Date): { event: PayoutEvent; patch: PayoutPatch } {
  const patch: PayoutPatch = { providerStatus: view.status, initiatedAt: now };
  const ratesOk = driftOk(view.ngnOut, p.ngnNetKobo, toleranceBps);
  if (p.fundingMode === "from_account") {
    // The provider takes the money from the account itself: a cancelled payout could still be paid, so a
    // payout on terms we did not quote is never released automatically.
    if (!ratesOk) return { event: { t: "initiate_review" }, patch: { ...patch, failureReason: "drift" } };
    return { event: { t: "initiated", mode: "from_account", driftOk: true }, patch };
  }
  // We send exactly what was reserved: a deposit for any other amount cancels before any money moves.
  const deposit = view.deposit;
  const depositOk = deposit !== null && deposit.amount === p.amountUsd;
  if (deposit) {
    patch.depositAddress = normalizeAddress("base", deposit.address);
    patch.depositAmountUsd = deposit.amount;
    patch.depositExpiresAt = deposit.expiresAt;
  }
  if (!ratesOk || !depositOk) patch.failureReason = ratesOk ? "deposit_mismatch" : "drift";
  return { event: { t: "initiated", mode: "deposit_address", driftOk: ratesOk && depositOk }, patch };
}

/**
 * `payout.initiate`: creates the provider payment for a reserved payout. Retry-safe, because the
 * payout id is the provider reference (an `unknown` is retried and finds the same payment).
 * - paused (D15): defer
 * - the account frozen or locked since the confirm (D9), read again just before the provider call: defer
 *   (`heldDeferMs`), no provider call, reserve kept
 * - ok: store the deposit and move to `initiated` (deposit address: `payout.fund` is enqueued), or `funded`
 *   (from account), or `failed` with the reserve released when the provider's terms drift
 * - rejected: `failed`, reserve released (from account: `needs_review`, reserve held)
 * - unknown, or our credentials refused: retry with backoff
 */
export async function initiatePayout(deps: InitiateDeps, payoutId: string): Promise<JobStep> {
  const now = deps.clock.now();
  const pre = await deps.uow.run(async (r) => {
    const p = await r.payouts.get(payoutId);
    if (!p || p.state !== "reserved") return null;
    if ((await r.config.effective("feature_flags", now)).value.payoutsPaused) return "paused" as const;
    const block = await blockOf(r, p.userId, now);
    if (block) return { held: block };
    return {
      p,
      risk: (await r.config.atVersion("risk_settings", p.riskVersion)).value,
      // The only place the account number is opened: it goes to the provider and nowhere else.
      bank: await r.accounts.bankAccountForPayout(p.userId, p.bankAccountId),
      wallet: await payoutWallet(r, p.userId),
    };
  });
  if (pre === null) return DONE;
  if (pre === "paused") return { do: "defer", ms: PAUSED_DEFER_MS };
  if ("held" in pre) {
    logHeld(deps.log, "payout.initiate_held", payoutId, { payoutId, block: pre.held.code });
    return { do: "defer", ms: heldDeferMs(pre.held, now) };
  }
  const { p, risk, bank, wallet } = pre;
  // Giving up on a payout the provider may already hold. Deposit address: nothing moves until we fund it,
  // so the reserve is released. From account: the provider pulls the money itself, and an earlier attempt
  // may have created the payment (attempt counts do not survive a crash mid-call), so a person decides.
  const giveUp = (failureReason: string): Promise<JobStep> =>
    settle(deps, payoutId, p.fundingMode === "from_account" ? { t: "initiate_review" } : { t: "initiate_rejected" }, { failureReason });
  if (!bank || !wallet) {
    deps.log.warn("payout.initiate_unavailable", { payoutId, bank: bank !== null, wallet: wallet !== null });
    return giveUp(bank ? "wallet_unavailable" : "bank_account_unavailable");
  }
  // D9, once more just before the call (from account, the provider pulls the money itself): a freeze or lock
  // since the pre-check holds it. Its own short read, committed before the call: no lock is held across it.
  const lastLook = deps.clock.now();
  const late = await deps.uow.run((r) => blockOf(r, p.userId, lastLook));
  if (late) {
    logHeld(deps.log, "payout.initiate_held", payoutId, { payoutId, block: late.code });
    return { do: "defer", ms: heldDeferMs(late, lastLook) };
  }

  let out: Outcome<OfframpView>;
  try {
    out = await deps.offramp.initiate({
      payoutId: p.id,
      amount: p.amountUsd,
      asset: "base:usdc",
      feeBps: p.feeBps,
      feeRecipient: deps.feeRecipient,
      refundAddress: wallet.baseAddress,
      beneficiary: { bankCode: bank.bankCode, accountNumber: bank.accountNumber, accountName: bank.accountName },
      // D14: the person moves their own money, under their verified name; the receipt number is the narration.
      senderName: bank.accountName,
      narration: p.serial,
      purpose: "own_account",
      funding: p.fundingMode === "from_account" ? { mode: "from_account", providerAccountId: wallet.providerAccountId } : { mode: "deposit_address" },
    });
  } catch {
    out = { kind: "unknown", evidence: "offramp initiate threw" };
  }
  if (out.kind === "unknown") {
    deps.log.warn("payout.initiate", { payoutId, outcome: "unknown" });
    return { do: "retry", reason: "offramp initiate outcome unknown" };
  }
  if (out.kind === "rejected") {
    deps.log.warn("payout.initiate", { payoutId, outcome: "rejected", code: out.code });
    // Our credentials were refused: that says nothing about whether the payment exists. Retried like unknown.
    if (out.code === AUTH_REFUSED) return { do: "retry", reason: "offramp refused our credentials" };
    return giveUp(`initiate_rejected:${out.code}`);
  }
  const { event, patch } = fromView(p, out.value, risk.driftToleranceBps, deps.clock.now());
  deps.log.info("payout.initiate", { payoutId, outcome: "ok", event: event.t, ...(patch.failureReason ? { reason: patch.failureReason } : {}) });
  return settle(deps, payoutId, event, patch);
}

/** A `payout.initiate` that ran out of attempts: a person decides; the reserve stays held. */
export async function initiatePayoutDead(deps: PayoutJobDeps, payoutId: string): Promise<void> {
  for (let tries = 0; tries < 3; tries++) {
    const now = deps.clock.now();
    const applied = await payoutTx(deps, async (r, alerts) => {
      const p = await r.payouts.get(payoutId);
      if (!p || p.state !== "reserved") return null;
      return applyTransition(r, p, { t: "initiate_review" }, { now, alerts, patch: { failureReason: "initiate_dead" } });
    });
    if (applied?.result !== "conflict") return;
  }
  throw new Error(`payout ${payoutId} kept moving while its dead initiate was being flagged`);
}
