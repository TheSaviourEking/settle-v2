import { formatUsd, newId, parseUsd, usd, type Ngn, type Outcome, type Usd } from "@settle/contracts";
import { checkLimits, effectiveRate, feeFromBps, mulUsdRate, userAvailable, type LimitCheck } from "@settle/domain";
import { LIMIT_REFUSAL_TAIL, missingIdsFor, moneyOutRefusal, noteLimitReached, verifyHint } from "../compliance/limits.js";
import { resolveConfig } from "../config/resolve.js";
import { isId } from "../links/links.js";
import { bankNames, corridorOf, minCashout, moneyOutToday, type CashoutDeps } from "./options.js";
import { refuse } from "./refusal.js";

export type Quote = {
  id: string;
  amountUsd: Usd;
  feeUsd: Usd;
  feeBps: number;
  /** NGN per USD actually received (after the fee), two decimals. */
  effectiveRate: string;
  /** What the dollars are worth in naira before our fee. `ngnGross = ngnNet + feeNgn`. */
  ngnGross: Ngn;
  feeNgn: Ngn;
  /** What lands in the bank account. */
  ngnNet: Ngn;
  expiresAt: Date;
  bank: { name: string; last4: string };
};

const UNAVAILABLE = "Cash-out is not available right now. Try again shortly.";

/**
 * The person-facing refusal for a failed `checkLimits`, with the figure that applies today. `hint` (`cashoutHint`,
 * D20) goes on `AMOUNT_TOO_LARGE` and `LIMIT_EXCEEDED` only.
 */
export function limitRefusal<T>(
  check: Exclude<LimitCheck, { ok: true }>,
  minUsd: Usd,
  perTxUsd: bigint,
  corridorMaxUsd: Usd,
  hint: Record<string, string> = {},
): Outcome<T> {
  switch (check.code) {
    case "AMOUNT_TOO_SMALL":
      return refuse(check.code, `The smallest cash-out today is ${formatUsd(minUsd)}.`, { minUsd: minUsd.toString() });
    case "AMOUNT_TOO_LARGE": {
      const most = formatUsd(usd(perTxUsd < corridorMaxUsd ? perTxUsd : corridorMaxUsd));
      return refuse(check.code, `The most you can cash out at once today is ${most}. ${LIMIT_REFUSAL_TAIL}`, Object.keys(hint).length > 0 ? hint : undefined);
    }
    case "LIMIT_EXCEEDED": {
      const remaining = check.remaining ?? usd(0n);
      return refuse(check.code, `That is over today's limit for money out. You can cash out ${formatUsd(remaining)} more today. ${LIMIT_REFUSAL_TAIL}`, {
        remainingUsd: remaining.toString(),
        ...hint,
      });
    }
    case "INSUFFICIENT_BALANCE":
      return refuse(check.code, "That is more than your balance.");
  }
}

/** `verifyHint` for a cash-out: none over the corridor's maximum, which no tier raises. */
export const cashoutHint = (i: Parameters<typeof verifyHint>[0], corridorMaxUsd: Usd): Record<string, string> =>
  i.amount > corridorMaxUsd ? {} : verifyHint(i);

/**
 * Checks the user may cash out `amountUsd` and, if so, asks the provider for the naira it will pay
 * and stores a locked quote. The balance goes down by the full amount; our fee is a share of it
 * (D3). Nothing is reserved here: confirming the quote (Task 9) re-checks and reserves.
 */
export async function createQuote(
  deps: CashoutDeps,
  userId: string,
  i: { amountUsd: Usd; bankAccountId: string },
): Promise<Outcome<Quote>> {
  const now = deps.clock.now();
  const config = await resolveConfig(deps.uow, deps.clock);
  if (config.flags.value.payoutsPaused) return refuse("PAYOUTS_PAUSED", "Cash-outs are paused right now. Your balance is unchanged.");
  const corridor = corridorOf(deps.offramp);
  if (!corridor) return refuse("PROVIDER_UNAVAILABLE", UNAVAILABLE);

  const state = await deps.uow.run(async (r) => {
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return null;
    return {
      profile,
      bank: isId(i.bankAccountId) ? await r.accounts.bankAccountForQuote(userId, i.bankAccountId) : null,
      used: await moneyOutToday(r, userId, now),
      available: usd(await r.ledger.balance(userAvailable(userId))),
    };
  });
  if (!state) return refuse("NOT_FOUND", "Not found");
  const { profile, bank } = state;

  const blocked = moneyOutRefusal(profile, now, "Cash-outs are");
  if (blocked) return blocked;
  if (profile.walletStatus !== "ready") return refuse("WALLET_NOT_READY", "Your wallet is still being set up.");
  if (!bank) return refuse("BANK_ACCOUNT_NOT_FOUND", "That bank account was not found.");

  const minUsd = minCashout(config.risk.value, corridor);
  const tier = config.limits.value.tiers[String(profile.tier) as "1" | "2" | "3"];
  const check = checkLimits({
    amount: i.amountUsd,
    tier: profile.tier,
    limits: config.limits.value,
    usedToday: state.used,
    available: state.available,
    minUsd,
    corridorMaxUsd: corridor.maxUsd,
  });
  if (!check.ok) {
    // A refusal for the day's limit is the moment to say so (D17): the notice, once a day, in its own transaction.
    if (check.code === "LIMIT_EXCEEDED") await noteLimitReached(deps, userId, now);
    const missingIds = await deps.uow.run((r) => missingIdsFor(r, userId, profile.tier, config.flags.value));
    const hint = cashoutHint({ tier: profile.tier, limits: config.limits.value, flags: config.flags.value, amount: i.amountUsd, usedToday: state.used, missingIds }, corridor.maxUsd);
    return limitRefusal(check, minUsd, tier ? parseUsd(tier.perTxUsd) : 0n, corridor.maxUsd, hint);
  }

  const feeBps = config.fee.value.cashoutFeeBps;
  const quoted = await deps.offramp.quote({ amount: i.amountUsd, country: "NG", asset: "base:usdc", feeBps });
  if (quoted.kind === "unknown") return refuse("PROVIDER_UNAVAILABLE", UNAVAILABLE);
  // Both bounds were checked above, so a provider refusal is the provider's, not the person's.
  if (quoted.kind === "rejected") return refuse("PROVIDER_REJECTED", "The provider could not quote that amount.");

  const feeUsd = feeFromBps(i.amountUsd, feeBps);
  const ngnNet = quoted.value.ngnOut;
  if (ngnNet <= 0n) return refuse("AMOUNT_TOO_SMALL", `The smallest cash-out today is ${formatUsd(minUsd)}.`, { minUsd: minUsd.toString() });
  const rate = effectiveRate(ngnNet, usd(i.amountUsd - feeUsd));
  const feeNgn = mulUsdRate(feeUsd, rate);
  const ngnGross = (ngnNet + feeNgn) as Ngn;

  const ttlEnd = now.getTime() + config.risk.value.quoteTtlSeconds * 1000;
  const expiresAt = new Date(Math.min(ttlEnd, quoted.value.expiresAt.getTime()));
  // A quote that is already out of date helps no one.
  if (expiresAt.getTime() <= now.getTime()) return refuse("PROVIDER_UNAVAILABLE", UNAVAILABLE);

  const id = newId();
  await deps.uow.run((r) =>
    r.payouts.insertQuote({
      id,
      userId,
      bankAccountId: bank.id,
      amountUsd: i.amountUsd,
      feeBps,
      feeUsd,
      providerRate: quoted.value.providerRate,
      effectiveRate: rate,
      ngnGrossKobo: ngnGross,
      feeNgnKobo: feeNgn,
      ngnNetKobo: ngnNet,
      expiresAt,
      providerExpiresAt: quoted.value.expiresAt,
      feeVersion: config.fee.version,
      riskVersion: config.risk.version,
      limitsVersion: config.limits.version,
      createdAt: now,
    }),
  );
  const nameOf = await bankNames(deps.banks);
  return {
    kind: "ok",
    value: {
      id,
      amountUsd: i.amountUsd,
      feeUsd,
      feeBps,
      effectiveRate: rate,
      ngnGross,
      feeNgn,
      ngnNet,
      expiresAt,
      bank: { name: nameOf(bank.bankCode), last4: bank.last4 },
    },
  };
}
