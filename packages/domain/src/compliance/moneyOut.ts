export type MoneyOutBlock = null | { code: "ACCOUNT_FROZEN" } | { code: "MONEY_OUT_LOCKED"; unlockAt: Date };

/** The single block on money leaving an account: a freeze wins over a lock, and a lock ends at its instant, and an invalid time is a lock. Null means money may go out. */
export function moneyOutBlock(p: { frozenAt: Date | null; moneyOutLockedUntil: Date | null }, now: Date): MoneyOutBlock {
  if (p.frozenAt !== null) return { code: "ACCOUNT_FROZEN" };
  const until = p.moneyOutLockedUntil;
  if (Number.isNaN(now.getTime()) || (until !== null && Number.isNaN(until.getTime()))) {
    return { code: "MONEY_OUT_LOCKED", unlockAt: until ?? now };
  }
  if (until !== null && until.getTime() > now.getTime()) return { code: "MONEY_OUT_LOCKED", unlockAt: until };
  return null;
}
