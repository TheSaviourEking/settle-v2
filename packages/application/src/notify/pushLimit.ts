import type { Usd } from "@settle/contracts";
import type { Repos } from "@settle/ports";
import { lagosDay } from "../compliance/notices.js";
import { prefsOf } from "./prefs.js";
import { enqueuePush } from "./pushQueue.js";

/** Whether a day's money out is close to the daily limit: 90% of it or more, short of all of it (the limit email's). */
export const isNear = (used: Usd, daily: Usd): boolean => used * 10n >= daily * 9n && used < daily;

/**
 * In a money-out's own transaction: once per Lagos day, when the day's total (this one included) is close to the
 * daily limit and the person has Limits on. Push only; the limit's email is unchanged.
 */
export async function notePushLimitNear(r: Repos, n: { userId: string; usedAfter: Usd; daily: Usd; now: Date }): Promise<void> {
  if (!isNear(n.usedAfter, n.daily) || !(await prefsOf(r, n.userId)).limits) return;
  await enqueuePush(r, { event: "limit_near", userId: n.userId, subjectId: `${n.userId}:${lagosDay(n.now)}`, now: n.now });
}
