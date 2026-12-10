import { parseUsd, usd, type RiskSettings, type Usd } from "@settle/contracts";
import { lagosDayStart, moneyOutStatus } from "@settle/domain";
import type { BankDirectory, Clock, Logger, OfframpProvider, Repos, UnitOfWork } from "@settle/ports";
import { resolveConfig } from "../config/resolve.js";
import { refuse } from "./refusal.js";
import type { Outcome } from "@settle/contracts";

/** `logger` hears only of a limit notice that could not be recorded; no answer ever depends on it. */
export type CashoutDeps = { uow: UnitOfWork; clock: Clock; banks: BankDirectory; offramp: OfframpProvider; logger?: Logger | undefined };

export type CashoutOptions = {
  bankAccounts: Array<{ id: string; bankName: string; last4: string; accountName: string }>;
  tier: number;
  dailyUsd: Usd;
  usedTodayUsd: Usd;
  remainingUsd: Usd;
  minUsd: Usd;
  feeBps: number;
  paused: boolean;
  /**
   * D9, as the gates decide it (`moneyOutStatus`): `frozen` (nothing leaves until ops unfreezes; receiving still
   * works), else `locked` until `moneyOutLockedUntil`, which is null when the lock's end is not a valid time.
   */
  frozen: boolean;
  locked: boolean;
  moneyOutLockedUntil: Date | null;
};

/**
 * What the user has moved out today (Lagos day of `now`), against the one daily limit cash-outs, sends and
 * withdrawals share (P4 D12): payouts plus transfers. Read it under the user lock when deciding.
 */
export async function moneyOutToday(r: Repos, userId: string, now: Date): Promise<Usd> {
  const since = lagosDayStart(now);
  return usd((await r.payouts.usedToday(userId, since)) + (await r.transfers.usedToday(userId, since)));
}

/** The Nigerian corridor's bounds, which cap what the config allows. */
export function corridorOf(offramp: OfframpProvider): { minUsd: Usd; maxUsd: Usd } | null {
  const c = offramp.manifest.corridors.find((x) => x.country === "NG" && x.currency === "NGN");
  return c ? { minUsd: c.minUsd, maxUsd: c.maxUsd } : null;
}

/** The smallest cash-out: the config's minimum, or the corridor's if that is higher. */
export const minCashout = (risk: RiskSettings, corridor: { minUsd: Usd }): Usd => {
  const m = parseUsd(risk.minCashoutUsd);
  return usd(m > corridor.minUsd ? m : corridor.minUsd);
};

/** Bank names by code. If the directory cannot be read the code stands in for the name; nothing is cached. */
export async function bankNames(banks: BankDirectory): Promise<(code: string) => string> {
  let names = new Map<string, string>();
  try {
    const r = await banks.banks();
    if (r.kind === "ok") names = new Map(r.value.map((b) => [b.code, b.name]));
  } catch {
    // The directory is a convenience here: fall back to codes.
  }
  return (code) => names.get(code) ?? code;
}

/** What the cash-out screen needs: accounts (never their numbers), limits as they stand today, and whether cash-out is open. */
export async function cashoutOptions(deps: CashoutDeps, userId: string): Promise<Outcome<CashoutOptions>> {
  const now = deps.clock.now();
  const config = await resolveConfig(deps.uow, deps.clock);
  const corridor = corridorOf(deps.offramp);
  if (!corridor) return refuse("PROVIDER_UNAVAILABLE", "Cash-out is not available right now");
  const data = await deps.uow.run(async (r) => {
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return null;
    return {
      profile,
      accounts: await r.accounts.listBankAccountsPublic(userId),
      used: await moneyOutToday(r, userId, now),
    };
  });
  if (!data) return refuse("NOT_FOUND", "Not found");
  const tier = config.limits.value.tiers[String(data.profile.tier) as "1" | "2" | "3"];
  if (!tier) throw new RangeError(`No limits are configured for tier ${data.profile.tier}`);
  const daily = parseUsd(tier.dailyUsd);
  const nameOf = await bankNames(deps.banks);
  const status = moneyOutStatus(data.profile, now);
  return {
    kind: "ok",
    value: {
      bankAccounts: data.accounts.map((a) => ({ id: a.id, bankName: nameOf(a.bankCode), last4: a.last4, accountName: a.accountName })),
      tier: data.profile.tier,
      dailyUsd: daily,
      usedTodayUsd: data.used,
      remainingUsd: usd(daily > data.used ? daily - data.used : 0n),
      minUsd: minCashout(config.risk.value, corridor),
      feeBps: config.fee.value.cashoutFeeBps,
      paused: config.flags.value.payoutsPaused,
      frozen: status.frozen,
      locked: status.locked,
      moneyOutLockedUntil: status.lockedUntil,
    },
  };
}
