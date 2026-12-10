import { formatUsd, newId, ok, parseUsd, usd, type Outcome, type Usd } from "@settle/contracts";
import { checkLimits, userAvailable, type LimitCheck } from "@settle/domain";
import type { CashoutProfile, Clock, Logger, Repos, UnitOfWork, WalletProvider } from "@settle/ports";
import { LIMIT_REFUSAL_TAIL, missingIdsFor, moneyOutRefusal, noteLimitReached, verifyHint } from "../compliance/limits.js";
import { resolveConfig, type ResolvedConfig } from "../config/resolve.js";
import { CENT, cleanNote, isId, NOTE_MAX } from "../links/links.js";
import { payoutWallet } from "../payouts/applyTransition.js";
import { moneyOutToday } from "../payouts/options.js";
import { refuse } from "../payouts/refusal.js";
import { resolveRecipient } from "./recipients.js";

/** `logger` hears only of a limit notice that could not be recorded; no answer ever depends on it. */
export type SendDeps = { uow: UnitOfWork; clock: Clock; wallet: WalletProvider; logger?: Logger | undefined };

export type SendQuote = {
  quoteId: string;
  amount: Usd;
  /** The buffered network cost the sender pays on top (P4 D2). Never more is charged. */
  networkCost: Usd;
  /** `amount + networkCost`: what is set aside on confirm. */
  total: Usd;
  recipient: { username: string; displayName: string };
  expiresAt: Date;
};

const PAUSED = "Sending is paused right now. Your balance is unchanged.";

/**
 * P4 D2: `max(ceil_to_cent(estimate × bufferBps / 10 000), minUsd)`, in integer micro-USD. The estimate is
 * scaled exactly (no float), then rounded up to the next whole cent.
 */
export function networkBuffer(estimate: Usd, bufferBps: number, minUsd: Usd): Usd {
  if (!Number.isInteger(bufferBps) || bufferBps < 0) throw new RangeError("bufferBps must be a non-negative integer");
  if (estimate < 0n) throw new RangeError("estimate must not be negative");
  // ceil(estimate * bps / 10 000 / CENT) * CENT, as one integer division.
  const den = 10_000n * CENT;
  const scaled = ((estimate * BigInt(bufferBps) + den - 1n) / den) * CENT;
  return usd(scaled > minUsd ? scaled : minUsd);
}

/**
 * The person-facing refusal for a failed `checkLimits` on a send or withdrawal. The daily limit is shared with
 * cash-outs (P4 D12). `hint` (`verifyHint`, D20) goes on `AMOUNT_TOO_LARGE` and `LIMIT_EXCEEDED` only.
 */
export function sendLimitRefusal<T>(check: Exclude<LimitCheck, { ok: true }>, minUsd: Usd, perTxUsd: Usd, hint: Record<string, string> = {}): Outcome<T> {
  switch (check.code) {
    case "AMOUNT_TOO_SMALL":
      return refuse(check.code, `The smallest send is ${formatUsd(minUsd)}.`, { minUsd: minUsd.toString() });
    case "AMOUNT_TOO_LARGE":
      return refuse(check.code, `The most you can send at once today is ${formatUsd(perTxUsd)}. ${LIMIT_REFUSAL_TAIL}`, Object.keys(hint).length > 0 ? hint : undefined);
    case "LIMIT_EXCEEDED": {
      const remaining = check.remaining ?? usd(0n);
      return refuse(check.code, `That is over today's limit for money out. You can send ${formatUsd(remaining)} more today. ${LIMIT_REFUSAL_TAIL}`, {
        remainingUsd: remaining.toString(),
        ...hint,
      });
    }
    case "INSUFFICIENT_BALANCE":
      return refuse(check.code, "That is more than your balance, with the network cost. Nothing was sent.");
  }
}

/** The tier's per-transaction limit, for refusal copy. */
export const perTxOf = (limits: { tiers: Record<string, { perTxUsd: string } | undefined> }, tier: number): Usd => {
  const t = limits.tiers[String(tier)];
  return t ? parseUsd(t.perTxUsd) : usd(0n);
};

/**
 * Whether `linkId` is a request `senderId` may pay through Send: an open, unexpired link of the recipient for
 * exactly `amount`. If it is addressed to someone (`requested_from`), only that person may pay it; a link addressed
 * to no one can be paid by any Settle user, and only while no other send for it is in flight. Dismissing a request only hides it, so a dismissed one is still payable.
 */
async function requestPayable(r: Repos, senderId: string, recipientId: string, linkId: string, amount: Usd, now: Date): Promise<boolean> {
  if (!isId(linkId)) return false;
  const link = await r.links.getLink(recipientId, linkId);
  if (!link || link.status !== "open" || link.amount !== amount) return false;
  if (link.requestedFrom !== null && link.requestedFrom !== senderId) return false;
  if (link.expiresAt !== null && link.expiresAt.getTime() <= now.getTime()) return false;
  // A request is paid by one send at a time: while one is in flight (not failed) nobody else can start another.
  return !(await r.transfers.linkInFlight(linkId));
}

/** What a quote needs to know about the sender, read in one transaction. */
export type SenderState = { profile: CashoutProfile; sender: { providerAccountId: string } | null; used: Usd; available: Usd };

export async function senderState(r: Repos, userId: string, now: Date): Promise<Outcome<SenderState>> {
  const profile = await r.accounts.getCashoutProfile(userId);
  if (!profile) return refuse("NOT_FOUND", "Not found");
  return ok({
    profile,
    sender: await payoutWallet(r, userId),
    used: await moneyOutToday(r, userId, now),
    available: usd(await r.ledger.balance(userAvailable(userId))),
  });
}

/** Where a quoted transfer goes: a Settle user (a send) or a saved address (a withdrawal). */
export type QuoteDestination =
  | { kind: "send"; recipientUserId: string; withdrawAddressId: null; toAddress: string; linkId: string | null }
  | { kind: "withdraw"; recipientUserId: null; withdrawAddressId: string; toAddress: string; linkId: null };

/**
 * The part of a quote that sends and withdrawals share: the amount (whole cents), the note, the money-out
 * block (frozen or locked, D9), a ready wallet, a limits preview (daily limit shared with cash-outs, D12), the network fee estimate
 * to `dest.toAddress` buffered per D2, the balance covering `amount + buffer`, then `beforeStore` (any last
 * destination check) and the stored quote, pinned to the config versions it was decided under.
 */
export async function priceAndStore(
  deps: SendDeps,
  userId: string,
  now: Date,
  config: ResolvedConfig,
  state: SenderState,
  dest: QuoteDestination,
  i: { amount: Usd; note?: string | undefined },
  beforeStore?: () => Promise<Outcome<never> | null>,
): Promise<Outcome<{ quoteId: string; buffer: Usd; expiresAt: Date }>> {
  const { profile, sender } = state;
  if (i.amount % CENT !== 0n) return refuse("VALIDATION", "Amounts are in whole cents.");
  const n = cleanNote(i.note);
  if (!n) return refuse("VALIDATION", `Note must be at most ${NOTE_MAX} characters, with no control or invisible characters.`);
  const blocked = moneyOutRefusal(profile, now, "Sending is");
  if (blocked) return blocked;
  if (profile.walletStatus !== "ready" || !sender) return refuse("WALLET_NOT_READY", "Your wallet is still being set up.");

  const risk = config.risk.value;
  const minUsd = parseUsd(risk.minSendUsd);
  const limitInput = { amount: i.amount, tier: profile.tier, limits: config.limits.value, usedToday: state.used, minUsd };
  // A refusal for the day's limit is the moment to say so (D17): the notice, once a day, in its own transaction.
  const refused = async (check: Exclude<LimitCheck, { ok: true }>): Promise<Outcome<never>> => {
    if (check.code === "LIMIT_EXCEEDED") await noteLimitReached(deps, userId, now);
    const missingIds = await deps.uow.run((r) => missingIdsFor(r, userId, profile.tier, config.flags.value));
    return sendLimitRefusal(check, minUsd, perTxOf(config.limits.value, profile.tier), verifyHint({ ...limitInput, flags: config.flags.value, missingIds }));
  };
  const preview = checkLimits({ ...limitInput, available: state.available });
  if (!preview.ok) return refused(preview);

  const estimate = await deps.wallet.estimateFee({ providerAccountId: sender.providerAccountId, to: dest.toAddress, asset: "base:usdc", amount: i.amount });
  if (estimate.kind !== "ok") return refuse("FEE_UNAVAILABLE", "We couldn't get the network cost right now. Nothing was sent. Try again shortly.");
  const buffer = networkBuffer(estimate.value, risk.sendFeeBufferBps, parseUsd(risk.sendFeeMinUsd));
  // The balance must cover what confirm will set aside: the amount and the network cost.
  const covered = checkLimits({ ...limitInput, available: usd(state.available - buffer) });
  if (!covered.ok) return refused(covered);

  const last = beforeStore ? await beforeStore() : null;
  if (last) return last;

  const quoteId = newId();
  const expiresAt = new Date(now.getTime() + risk.quoteTtlSeconds * 1000);
  await deps.uow.run((r) =>
    r.transfers.insertQuote({
      id: quoteId,
      userId,
      ...dest,
      amountUsd: i.amount,
      bufferUsd: buffer,
      estimateUsd: estimate.value,
      note: n.note,
      riskVersion: config.risk.version,
      limitsVersion: config.limits.version,
      flagsVersion: config.flags.version,
      expiresAt,
      createdAt: now,
    }),
  );
  return ok({ quoteId, buffer, expiresAt });
}

/**
 * Quotes a send of `amount` to the Settle user `username`: checks the kill switch, the recipient, the amount
 * (whole cents, at least `minSendUsd`) and a limits preview; asks the wallet for a network fee estimate from
 * the sender's account to the recipient's Base address, buffers it (D2) and stores a quote pinned to the
 * config versions it was decided under. Nothing is reserved: confirming re-checks under the user lock.
 * A fee estimate that is not `ok` is FEE_UNAVAILABLE and stores nothing.
 */
export async function quoteSend(
  deps: SendDeps,
  userId: string,
  i: { username: string; amount: Usd; note?: string; linkId?: string },
): Promise<Outcome<SendQuote>> {
  const now = deps.clock.now();
  const config = await resolveConfig(deps.uow, deps.clock);
  if (config.flags.value.sendsPaused) return refuse("SENDS_PAUSED", PAUSED);

  const state = await deps.uow.run(async (r) => {
    const recipient = await resolveRecipient(r, userId, i.username);
    if (recipient.kind !== "ok") return recipient;
    const sender = await senderState(r, userId, now);
    if (sender.kind !== "ok") return sender;
    // A bad link is refused here, before any provider call (the fee estimate) is made.
    if (i.linkId !== undefined && !(await requestPayable(r, userId, recipient.value.userId, i.linkId, i.amount, now))) {
      return refuse("REQUEST_NOT_FOUND", "That request was not found, or is no longer open.");
    }
    return ok({ recipient: recipient.value, sender: sender.value });
  });
  if (state.kind !== "ok") return state;
  const { recipient } = state.value;

  const priced = await priceAndStore(
    deps,
    userId,
    now,
    config,
    state.value.sender,
    { kind: "send", recipientUserId: recipient.userId, withdrawAddressId: null, toAddress: recipient.baseAddress, linkId: i.linkId ?? null },
    { amount: i.amount, note: i.note },
  );
  if (priced.kind !== "ok") return priced;
  return ok({
    quoteId: priced.value.quoteId,
    amount: i.amount,
    networkCost: priced.value.buffer,
    total: usd(i.amount + priced.value.buffer),
    recipient: { username: recipient.username, displayName: recipient.displayName },
    expiresAt: priced.value.expiresAt,
  });
}
