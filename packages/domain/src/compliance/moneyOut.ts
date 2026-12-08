export type MoneyOutBlock = null | { code: "ACCOUNT_FROZEN" } | { code: "MONEY_OUT_LOCKED"; unlockAt: Date };

/** The single block on money leaving an account: a freeze wins over a lock, and a lock ends at its instant. Null means money may go out. */
export function moneyOutBlock(p: { frozenAt: Date | null; moneyOutLockedUntil: Date | null }, now: Date): MoneyOutBlock {
  if (p.frozenAt !== null) return { code: "ACCOUNT_FROZEN" };
  if (p.moneyOutLockedUntil !== null && p.moneyOutLockedUntil.getTime() > now.getTime()) {
    return { code: "MONEY_OUT_LOCKED", unlockAt: p.moneyOutLockedUntil };
  }
  return null;
}
