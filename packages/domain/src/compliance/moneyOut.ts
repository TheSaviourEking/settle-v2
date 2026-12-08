/** `unlockAt` is null when the lock's end is not a valid time: the refusal then names no time. */
export type MoneyOutBlock = null | { code: "ACCOUNT_FROZEN" } | { code: "MONEY_OUT_LOCKED"; unlockAt: Date | null };

const valid = (d: Date): boolean => !Number.isNaN(d.getTime());

/**
 * The single block on money leaving an account: a freeze wins over a lock, and a lock ends at its instant.
 * An invalid time (now or the lock's end) is a lock, so a corrupt value never lets money out. Null means
 * money may go out.
 */
export function moneyOutBlock(p: { frozenAt: Date | null; moneyOutLockedUntil: Date | null }, now: Date): MoneyOutBlock {
  if (p.frozenAt !== null) return { code: "ACCOUNT_FROZEN" };
  const until = p.moneyOutLockedUntil;
  if (until !== null && !valid(until)) return { code: "MONEY_OUT_LOCKED", unlockAt: null };
  if (!valid(now)) return { code: "MONEY_OUT_LOCKED", unlockAt: until };
  if (until !== null && until.getTime() > now.getTime()) return { code: "MONEY_OUT_LOCKED", unlockAt: until };
  return null;
}

/**
 * What a view shows of `moneyOutBlock`, so a screen never disagrees with the gates: `frozen`, or `locked` with
 * `lockedUntil` (null when the lock's end is not a valid time). A freeze wins over a lock.
 */
export function moneyOutStatus(p: { frozenAt: Date | null; moneyOutLockedUntil: Date | null }, now: Date): { frozen: boolean; locked: boolean; lockedUntil: Date | null } {
  const block = moneyOutBlock(p, now);
  if (block?.code === "MONEY_OUT_LOCKED") return { frozen: false, locked: true, lockedUntil: block.unlockAt };
  return { frozen: block?.code === "ACCOUNT_FROZEN", locked: false, lockedUntil: null };
}
