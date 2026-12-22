import { newId, ok, parseUsd, usd, type FeatureFlags, type Outcome, type PayoutState } from "@settle/contracts";
import { checkLimits, newSerial, payoutReserveEntry, userAvailable, userReserved, type SerialRandom } from "@settle/domain";
import type { CashoutProfile, FundingMode, PayoutQuoteRecord, PayoutRecord, Repos, StepUpKey } from "@settle/ports";
import { missingIdsFor, moneyOutRefusal, noteLimitIfReached, noteLimitReached } from "../compliance/limits.js";
import { consumeStepUp, verifyStepUpCode } from "../identity/stepUp.js";
import { isId } from "../links/links.js";
import { bankNames, corridorOf, minCashout, moneyOutToday, type CashoutDeps } from "./options.js";
import { cashoutHint, limitRefusal } from "./quote.js";
import { refuse } from "./refusal.js";
import { notePushLimitNear } from "../notify/pushLimit.js";

export type ConfirmDeps = CashoutDeps & { pepper: string; random: SerialRandom };
export type Confirmed = { payoutId: string; serial: string; state: PayoutState };

/** The worker topic that starts a reserved payout with the provider. */
export const PAYOUT_INITIATE = "payout.initiate";

const QUOTE_NOT_FOUND = "That quote was not found.";
const SERIAL_TRIES = 5;

/** A refusal raised inside the transaction, so everything it wrote rolls back. */
class Refused extends Error {
  constructor(readonly outcome: Outcome<never>) {
    super("refused");
  }
}

const confirmed = (p: PayoutRecord): Confirmed => ({ payoutId: p.id, serial: p.serial, state: p.state });

/**
 * Everything that does not need the code: the quote is the user's, unused and unexpired; cash-outs are
 * not paused; the account is neither frozen nor locked (D9); the wallet is ready; the bank account is still theirs.
 * Returns the refusal, or what the reserve needs.
 */
async function gates(
  r: Repos,
  userId: string,
  quoteId: string,
  profile: CashoutProfile,
  now: Date,
): Promise<Outcome<never> | { quote: PayoutQuoteRecord; bank: { bankCode: string; last4: string }; flags: FeatureFlags }> {
  const quote = await r.payouts.getQuote(userId, quoteId);
  if (!quote) return refuse("NOT_FOUND", QUOTE_NOT_FOUND);
  if (quote.usedAt || quote.expiresAt.getTime() <= now.getTime()) {
    return refuse("QUOTE_EXPIRED", "That quote has expired. Get a new one to see today's rate.");
  }
  const flags = (await r.config.effective("feature_flags", now)).value;
  if (flags.payoutsPaused) return refuse("PAYOUTS_PAUSED", "Cash-outs are paused right now. Your balance is unchanged.");
  const blocked = moneyOutRefusal(profile, now, "Cash-outs are");
  if (blocked) return blocked;
  if (profile.walletStatus !== "ready") return refuse("WALLET_NOT_READY", "Your wallet is still being set up.");
  const bank = await r.accounts.bankAccountForQuote(userId, quote.bankAccountId);
  if (!bank) return refuse("BANK_ACCOUNT_NOT_FOUND", "That bank account was not found.");
  return { quote, bank, flags };
}

const isRefusal = (g: Awaited<ReturnType<typeof gates>>): g is Outcome<never> => "kind" in g;

/**
 * Confirms a quote: the moment money is set aside. In one transaction, under the user's row lock
 * (taken first, so two tabs or a double tap are serialised): consume the step-up code, check limits
 * (with the quote's limits version) against today's usage and the available balance read under the
 * lock, insert the payout, post the reserve, mark the quote used and enqueue `payout.initiate`. Any
 * refusal or failure leaves none of it. Confirming a quote that already has a payout returns that payout.
 *
 * Refusals, first failure wins: the quote, paused, frozen or locked, wallet, bank account; then the code; then
 * limits; then the balance. Only a wrong code leaves a trace (its attempt, counted by step-up). A limit refusal
 * carries the D20 verify hint.
 *
 * D17: a confirm that takes the day's money out to the daily limit, or is refused LIMIT_EXCEEDED, then records
 * the day's limit notice (`noteLimitReached`), in a transaction of its own. A repeated confirm answered with its
 * payout makes good a notice the first one lost (`noteLimitIfReached`).
 */
export async function confirmCashout(deps: ConfirmDeps, userId: string, i: { quoteId: string; code: string }): Promise<Outcome<Confirmed>> {
  if (!isId(i.quoteId)) return refuse("NOT_FOUND", QUOTE_NOT_FOUND);
  const now = deps.clock.now();
  const corridor = corridorOf(deps.offramp);
  if (!corridor) return refuse("PROVIDER_UNAVAILABLE", "Cash-out is not available right now. Try again shortly.");

  // Pre-flight, without the lock: refuse before the code is tried (and an attempt spent), and answer a
  // repeat confirm without needing a code that is already used. Re-checked under the lock below.
  // A repeat of a confirm that committed: answered with its payout, after the limit notice is made good.
  const replay = async (p: PayoutRecord): Promise<Outcome<Confirmed>> => {
    await noteLimitIfReached(deps, userId, deps.clock.now());
    return ok(confirmed(p));
  };
  const pre = await deps.uow.run(async (r): Promise<PayoutRecord | Outcome<never> | null> => {
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return refuse("NOT_FOUND", QUOTE_NOT_FOUND);
    const existing = await r.payouts.findByQuote(userId, i.quoteId);
    if (existing) return existing;
    const g = await gates(r, userId, i.quoteId, profile, now);
    return isRefusal(g) ? g : null;
  });
  if (pre) return "kind" in pre ? pre : replay(pre);

  const key: StepUpKey = { userId, purpose: "cash_out", subjectId: i.quoteId };
  const proof = await verifyStepUpCode(deps, { ...key, code: i.code });
  if (proof.kind !== "ok") {
    // A double tap whose twin committed first has used the code: the answer is the twin's payout.
    const existing = await deps.uow.run((r) => r.payouts.findByQuote(userId, i.quoteId));
    return existing ? replay(existing) : proof;
  }
  // The bank directory is a provider call: never inside the transaction.
  const nameOf = await bankNames(deps.banks);

  // When the decision was made, and whether it took the day's money out to the limit: set inside, used after commit.
  let decidedAt = now;
  let reached = false;
  const replayed: { payout: PayoutRecord | null } = { payout: null };
  let outcome: Outcome<Confirmed>;
  try {
    outcome = await deps.uow.run(async (r): Promise<Outcome<Confirmed>> => {
      // The per-user mutex. Everything below reads after it, in this transaction.
      const profile = await r.accounts.lockCashoutProfile(userId);
      if (!profile) throw new Refused(refuse("NOT_FOUND", QUOTE_NOT_FOUND));
      // Time has passed since pre-flight (the code check, the bank directory, the lock wait): every
      // expiry check and timestamp from here on uses the time the lock was granted.
      const at = deps.clock.now();
      decidedAt = at;
      const existing = await r.payouts.findByQuote(userId, i.quoteId);
      if (existing) {
        replayed.payout = existing;
        return ok(confirmed(existing));
      }
      const g = await gates(r, userId, i.quoteId, profile, at);
      if (isRefusal(g)) throw new Refused(g);
      const { quote, bank } = g;

      const consumed = await consumeStepUp(r, proof.value, key, at);
      if (consumed.kind !== "ok") throw new Refused(consumed);

      // The limits the person was quoted under, not today's.
      const limits = (await r.config.atVersion("limit_tiers", quote.limitsVersion)).value;
      const risk = (await r.config.atVersion("risk_settings", quote.riskVersion)).value;
      const minUsd = minCashout(risk, corridor);
      // Cash-outs and sends share the day's limit (P4 D12), read under the lock both confirms take.
      const usedToday = await moneyOutToday(r, userId, at);
      const check = checkLimits({
        amount: quote.amountUsd,
        tier: profile.tier,
        limits,
        usedToday,
        available: usd(await r.ledger.balance(userAvailable(userId))),
        minUsd,
        corridorMaxUsd: corridor.maxUsd,
      });
      const tierLimits = limits.tiers[String(profile.tier) as "1" | "2" | "3"];
      if (!check.ok) {
        const missingIds = await missingIdsFor(r, userId, profile.tier, g.flags);
        const hint = cashoutHint({ tier: profile.tier, limits, flags: g.flags, amount: quote.amountUsd, usedToday, missingIds }, corridor.maxUsd);
        throw new Refused(limitRefusal(check, minUsd, tierLimits ? parseUsd(tierLimits.perTxUsd) : 0n, corridor.maxUsd, hint));
      }

      const fundingMode: FundingMode =
        g.flags.offrampFromAccount && deps.offramp.manifest.funding.includes("from_account") ? "from_account" : "deposit_address";
      const payoutId = newId();
      let serial: string | null = null;
      for (let n = 0; n < SERIAL_TRIES && serial === null; n++) {
        const candidate = newSerial(deps.random);
        const inserted = await r.payouts.insert({
          id: payoutId,
          userId,
          serial: candidate,
          quoteId: quote.id,
          bankAccountId: quote.bankAccountId,
          bankLabel: `${nameOf(bank.bankCode)} ···${bank.last4}`,
          amountUsd: quote.amountUsd,
          feeUsd: quote.feeUsd,
          feeBps: quote.feeBps,
          ngnNetKobo: quote.ngnNetKobo,
          effectiveRate: quote.effectiveRate,
          fundingMode,
          feeVersion: quote.feeVersion,
          riskVersion: quote.riskVersion,
          limitsVersion: quote.limitsVersion,
          createdAt: at,
        });
        if (inserted) serial = candidate;
      }
      if (serial === null) throw new Error(`no free payout serial after ${SERIAL_TRIES} tries`);

      await r.ledger.ensureAccount(userReserved(userId), "user_reserved");
      await r.ledger.post(payoutReserveEntry({ payoutId, userId, amount: quote.amountUsd }));
      // Defense in depth behind the user lock: the reserve must never take available below zero. Not a
      // database CHECK, because `late_sent` may legitimately do so. Throwing rolls the whole confirm back.
      if ((await r.ledger.balance(userAvailable(userId))) < 0n) throw new Error(`payout ${payoutId} would overspend available`);
      if (!(await r.payouts.markQuoteUsed(quote.id, at))) throw new Error(`quote ${quote.id} was used under the user lock`);
      await r.outbox.enqueue({ topic: PAYOUT_INITIATE, key: payoutId, payload: { payoutId }, availableAt: at });
      reached = tierLimits !== undefined && usedToday + quote.amountUsd >= parseUsd(tierLimits.dailyUsd);
      if (tierLimits) await notePushLimitNear(r, { userId, usedAfter: usd(usedToday + quote.amountUsd), daily: parseUsd(tierLimits.dailyUsd), now: at });
      return ok({ payoutId, serial, state: "reserved" });
    });
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    outcome = e.outcome;
    reached = outcome.kind === "rejected" && outcome.code === "LIMIT_EXCEEDED";
  }
  if (replayed.payout) return replay(replayed.payout);
  if (reached) await noteLimitReached(deps, userId, decidedAt);
  return outcome;
}
