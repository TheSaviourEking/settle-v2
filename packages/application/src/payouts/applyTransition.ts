import { normalizeAddress, type PayoutState, type Usd } from "@settle/contracts";
import {
  holder,
  networkCostEntry,
  payoutCompleteEntry,
  payoutLateSentEntry,
  payoutReleaseEntry,
  payoutSentEntry,
  settleFeeWallet,
  settleFees,
  settleNetworkCosts,
  transition,
  userAvailable,
  type PayoutEffect,
  type PayoutEvent,
} from "@settle/domain";
import type { Clock, ErrorReporter, Logger, PayoutPatch, PayoutRecord, Repos, UnitOfWork } from "@settle/ports";

/** The worker topic that funds an initiated payout: sends the deposit, at most once. */
export const PAYOUT_FUND = "payout.fund";
/** The worker topic that emails the person about their cash-out. */
export const NOTIFY_CASHOUT = "notify.cashout";

/** What every payout job needs. */
export type PayoutJobDeps = { uow: UnitOfWork; clock: Clock; log: Logger; reporter: ErrorReporter };

/** Payout ids to flag for review once the transaction commits (see `payoutTx`). */
export type Alerts = string[];

export type TransitionContext = {
  now: Date;
  /** `flag_review` adds the payout here; the caller raises the alerts after its commit. */
  alerts: Alerts;
  /** Columns to store with the transition. */
  patch?: PayoutPatch;
  /** The provider's reported fee for `post_complete`; the payout's quoted fee if absent. */
  feeUsd?: Usd | null;
};

/**
 * `applied`: the state change, its postings and its messages are written in the caller's transaction.
 * `unchanged`: nothing to write. `conflict`: the payout moved since it was read; nothing was written.
 */
export type Applied = { result: "applied" | "unchanged" | "conflict"; next: PayoutState; effects: PayoutEffect[] };

/** States in which the deposit has reached the provider. */
const MONEY_LEFT: ReadonlySet<PayoutState> = new Set(["funded", "processing", "completed", "returning"]);

/** The user's wallet: the account that funds payouts and the Base address refunds come back to. */
export async function payoutWallet(r: Repos, userId: string): Promise<{ provider: string; providerAccountId: string; baseAddress: string } | null> {
  const base = (await r.links.walletAddresses(userId)).find((a) => a.chain === "base");
  if (!base) return null;
  const [owner] = await r.deposits.ownersOf("base", [normalizeAddress("base", base.address)]);
  if (!owner || owner.userId !== userId) return null;
  return { provider: owner.provider, providerAccountId: owner.providerAccountId, baseAddress: owner.address };
}

/** The USDC holder the user's payouts leave from (D9). */
export async function payoutHolder(r: Repos, userId: string): Promise<string> {
  const w = await payoutWallet(r, userId);
  if (!w) throw new Error(`user ${userId} has no Base wallet to post a payout against`);
  return holder(w.provider, w.providerAccountId, "USDC");
}

/** The funding transfer's network fee (D8): Settle absorbs it. Idempotent by its key. */
export async function postNetworkCost(r: Repos, p: PayoutRecord, feeUsd: Usd): Promise<void> {
  if (feeUsd <= 0n) return;
  await r.ledger.ensureAccount(settleNetworkCosts(), "settle_network_costs");
  await r.ledger.post(networkCostEntry({ payoutId: p.id, holderKey: await payoutHolder(r, p.userId), feeUsd }));
}

/** Alerts a person. Only the payout id leaves: no amounts, names or account details. */
export function flagReview(ctx: { log: Logger; reporter: ErrorReporter }, payoutId: string): void {
  ctx.log.error("payout.needs_review", { payoutId });
  ctx.reporter.capture(new Error("payout needs review"), { payoutId });
}

/**
 * One transaction for payout work: `fn` collects review alerts, which are raised only once the
 * transaction has committed, so a rolled-back transition never alerts anyone.
 */
export async function payoutTx<T>(deps: Pick<PayoutJobDeps, "uow" | "log" | "reporter">, fn: (r: Repos, alerts: Alerts) => Promise<T>): Promise<T> {
  let alerts: Alerts = [];
  const out = await deps.uow.run((r) => {
    alerts = []; // only the attempt that commits counts
    return fn(r, alerts);
  });
  for (const payoutId of alerts) flagReview(deps, payoutId);
  return out;
}

async function runEffect(r: Repos, p: PayoutRecord, effect: PayoutEffect, ctx: TransitionContext): Promise<void> {
  switch (effect) {
    case "post_release":
      await r.ledger.ensureAccount(userAvailable(p.userId), "user_available");
      await r.ledger.post(payoutReleaseEntry({ payoutId: p.id, userId: p.userId, amount: p.amountUsd }));
      return;
    case "post_late_sent":
      await r.ledger.ensureAccount(userAvailable(p.userId), "user_available");
      await r.ledger.post(payoutLateSentEntry({ payoutId: p.id, userId: p.userId, holderKey: await payoutHolder(r, p.userId), amount: p.amountUsd }));
      return;
    case "post_sent":
      await r.ledger.post(payoutSentEntry({ payoutId: p.id, userId: p.userId, holderKey: await payoutHolder(r, p.userId), amount: p.amountUsd }));
      return;
    case "post_complete":
      await r.ledger.ensureAccount(settleFeeWallet(), "settle_fee_wallet");
      await r.ledger.ensureAccount(settleFees(), "settle_fees");
      await r.ledger.post(
        payoutCompleteEntry({ payoutId: p.id, userId: p.userId, holderKey: await payoutHolder(r, p.userId), amount: p.amountUsd, feeUsd: ctx.feeUsd ?? p.feeUsd }),
      );
      return;
    case "enqueue_fund":
      await r.outbox.enqueue({ topic: PAYOUT_FUND, key: p.id, payload: { payoutId: p.id }, availableAt: ctx.now });
      return;
    case "notify_done":
    case "notify_returned": {
      const kind = effect === "notify_done" ? "done" : "returned";
      await r.outbox.enqueue({ topic: NOTIFY_CASHOUT, key: `${p.id}:${kind}`, payload: { payoutId: p.id, kind }, availableAt: ctx.now });
      return;
    }
    case "flag_review":
      ctx.alerts.push(p.id);
      return;
    default: {
      const unreachable: never = effect;
      throw new Error(`unknown payout effect ${String(unreachable)}`);
    }
  }
}

/**
 * Runs the state machine on `p` (as read in this transaction) and, in the caller's transaction, moves the
 * payout (optimistic on its version) and then executes the effects. A lost race writes nothing and
 * returns `conflict`: the caller re-reads. A transition that changes nothing writes nothing.
 */
export async function applyTransition(r: Repos, p: PayoutRecord, event: PayoutEvent, ctx: TransitionContext): Promise<Applied> {
  const { next, effects } = transition(p.state, event);
  const patch: PayoutPatch = { ...ctx.patch };
  if (next !== p.state) patch.state = next;
  if (MONEY_LEFT.has(next) && p.fundedAt === null) patch.fundedAt = ctx.now;
  if (next === "completed" && p.completedAt === null) patch.completedAt = ctx.now;
  const writes = Object.values(patch).some((v) => v !== undefined);
  if (!writes && effects.length === 0) return { result: "unchanged", next, effects };

  // The version check comes first: a racer that lost must not have posted anything.
  if (!(await r.payouts.advance(p.id, p.stateVersion, patch, { at: ctx.now, data: { ...event } }))) {
    return { result: "conflict", next: p.state, effects: [] };
  }
  for (const effect of effects) await runEffect(r, p, effect, ctx);
  return { result: "applied", next, effects };
}
