import { parseUsd, usd, type LimitTiers, type Usd } from "@settle/contracts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Midnight at the start of `now`'s calendar day in Africa/Lagos (UTC+1, no daylight saving), as an instant. */
export function lagosDayStart(now: Date): Date {
  const local = now.getTime() + HOUR_MS;
  return new Date(local - (((local % DAY_MS) + DAY_MS) % DAY_MS) - HOUR_MS);
}

export type LimitCode = "AMOUNT_TOO_SMALL" | "AMOUNT_TOO_LARGE" | "LIMIT_EXCEEDED" | "INSUFFICIENT_BALANCE";
export type LimitCheck = { ok: true } | { ok: false; code: LimitCode; remaining?: Usd };

/**
 * Whether `amount` may be cashed out or sent now. Checked in this order, the first failure wins: the
 * caller's minimum, the per-transaction limit (the tier's, or a cash-out corridor's maximum if lower; a
 * send has no corridor and passes none), the daily limit
 * (`usedToday` counts cash-outs and sends together), then the available balance. `remaining` is what
 * is left of today's limit when that is what failed. Throws RangeError for a tier the config does not define.
 */
export function checkLimits(i: {
  amount: Usd;
  tier: number;
  limits: LimitTiers;
  usedToday: Usd;
  available: Usd;
  minUsd: Usd;
  corridorMaxUsd?: Usd;
}): LimitCheck {
  const t = i.limits.tiers[String(i.tier) as "1" | "2" | "3"];
  if (t === undefined) throw new RangeError(`No limits are configured for tier ${i.tier}`);
  if (i.amount <= 0n || i.amount < i.minUsd) return { ok: false, code: "AMOUNT_TOO_SMALL" };
  const perTx = parseUsd(t.perTxUsd);
  if (i.amount > perTx || (i.corridorMaxUsd !== undefined && i.amount > i.corridorMaxUsd)) return { ok: false, code: "AMOUNT_TOO_LARGE" };
  const daily = parseUsd(t.dailyUsd);
  if (i.usedToday + i.amount > daily) {
    return { ok: false, code: "LIMIT_EXCEEDED", remaining: usd(daily > i.usedToday ? daily - i.usedToday : 0n) };
  }
  if (i.amount > i.available) return { ok: false, code: "INSUFFICIENT_BALANCE" };
  return { ok: true };
}

/**
 * Whether this deposit takes the day's receipts from at or below the tier's money-in review threshold to
 * above it, so it opens a review exactly once. A threshold is never a refusal: getting paid is never
 * paused. Throws RangeError for a tier the config does not define.
 */
export function receiveCrossesThreshold(i: { tier: number; limits: LimitTiers; receivedBefore: Usd; amount: Usd }): boolean {
  const t = i.limits.tiers[String(i.tier) as "1" | "2" | "3"];
  if (t === undefined) throw new RangeError(`No limits are configured for tier ${i.tier}`);
  const threshold = parseUsd(t.inDailyUsd);
  return i.receivedBefore <= threshold && i.receivedBefore + i.amount > threshold;
}
