import { newId, parseUsd, usd, type FeatureFlags, type LimitsView, type LimitTiers, type Outcome, type Usd } from "@settle/contracts";
import { lagosDayStart, missingTier2Ids, moneyOutBlock, moneyOutStatus, receiveCrossesThreshold, tiersOpenAbove } from "@settle/domain";
import type { CashoutProfile, Clock, ErrorReporter, IdKind, Logger, Repos, UnitOfWork } from "@settle/ports";
import { resolveConfig } from "../config/resolve.js";
import { moneyOutToday } from "../payouts/options.js";
import { refuse } from "../payouts/refusal.js";
import { tierLabels } from "./country.js";
import { lagosDay, NOTIFY_COMPLIANCE, type CompliancePayload } from "./notices.js";

/** How every money-out limit refusal ends: nothing moved, and money in is never limited. */
export const LIMIT_REFUSAL_TAIL = "Your balance is unchanged. Getting paid is never paused by a limit.";

const DAY_MS = 86_400_000;
type TierKey = "1" | "2" | "3";
const tierLimits = (limits: LimitTiers, tier: number) => limits.tiers[String(tier) as TierKey];

/**
 * D20: the tier that would allow this money out, for the "verify to raise it" prompt on a `LIMIT_EXCEEDED`,
 * `AMOUNT_TOO_LARGE` or `TIER_REQUIRED` refusal. The lowest enabled tier above `tier` whose per-transaction limit
 * holds `amount` and whose daily limit holds `usedToday + amount`, as `{ verifyTier, verifyDailyUsd }` (micro-USD);
 * empty when no tier would, or none is open (`tiersOpenAbove`).
 *  - A Tier 1 user also gets `verifyIds`: the Tier 2 IDs to verify first, whichever tier the hint names ("nin,bvn",
 *    or "nin" with `tier2RequiresBvn` off).
 *  - `missingIds` (`missingIdsFor`): the Tier 2 IDs a user at Tier 2 or above still lacks. Any at all means no
 *    hint: Tier 3 waits for the ID, and a money flow never asks for it (D20). Ignored below Tier 2.
 */
export function verifyHint(i: { tier: number; limits: LimitTiers; flags: FeatureFlags; amount: Usd; usedToday: Usd; missingIds: IdKind[] }): Record<string, string> {
  if (i.tier >= 2 && i.missingIds.length > 0) return {};
  for (const t of tiersOpenAbove(i.tier, i.flags)) {
    const l = tierLimits(i.limits, t);
    const daily = parseUsd(l.dailyUsd);
    if (parseUsd(l.perTxUsd) >= i.amount && daily >= i.usedToday + i.amount) {
      return { verifyTier: String(t), verifyDailyUsd: daily.toString(), ...(i.tier < 2 ? { verifyIds: i.flags.tier2RequiresBvn ? "nin,bvn" : "nin" } : {}) };
    }
  }
  return {};
}

/**
 * `verifyHint`'s `missingIds`: the Tier 2 IDs a user at Tier 2 or above lacks under `flags`, read in the caller's
 * transaction. Below Tier 2 the hint does not use it, so nothing is read. Call it only to build a refusal.
 */
export async function missingIdsFor(r: Repos, userId: string, tier: number, flags: FeatureFlags): Promise<IdKind[]> {
  return tier >= 2 ? missingTier2Ids(await r.compliance.kycStatus(userId), flags.tier2RequiresBvn) : [];
}

/**
 * D9: the one block on money leaving, as a refusal, or null when money may go. A freeze is ACCOUNT_FROZEN (no
 * detail). A lock is MONEY_OUT_LOCKED: `onHold` names what waits ("Cash-outs are") until `{ unlockAt }`; a lock
 * whose end is not a valid time still refuses, naming no time.
 */
export function moneyOutRefusal(profile: Pick<CashoutProfile, "frozenAt" | "moneyOutLockedUntil">, now: Date, onHold: string): Outcome<never> | null {
  const block = moneyOutBlock(profile, now);
  if (block === null) return null;
  if (block.code === "ACCOUNT_FROZEN") {
    return refuse("ACCOUNT_FROZEN", "Your account is frozen while we look into it, so money can't leave it. Your balance is safe, and getting paid still works.");
  }
  if (block.unlockAt === null) return refuse("MONEY_OUT_LOCKED", "Money can't leave your account right now. Your balance is safe.");
  const at = block.unlockAt.toISOString();
  return refuse("MONEY_OUT_LOCKED", `${onHold} on hold for your account until ${at}.`, { unlockAt: at });
}

/** Whether the day's money out has reached the person's daily limit at `at` (that day's config, their tier). */
async function limitIsReached(r: Repos, userId: string, at: Date): Promise<boolean> {
  const profile = await r.accounts.getCashoutProfile(userId);
  const own = profile ? tierLimits((await r.config.effective("limit_tiers", at)).value, profile.tier) : undefined;
  return own !== undefined && (await moneyOutToday(r, userId, at)) >= parseUsd(own.dailyUsd);
}

/**
 * D17: the day's `limit_reached` email, once per user and Lagos day of `at`. In a transaction of its own (the
 * confirm has committed, or a refused one has rolled back): the notice and its outbox message land together or
 * not at all. The notice records whether the day's money out had reached the limit by then, or what was refused would
 * have gone over it. Never fails the confirm it follows: a failure is logged, and the day's next confirm or refusal
 * tries again.
 */
export async function noteLimitReached(deps: { uow: UnitOfWork; logger?: Logger | undefined }, userId: string, at: Date): Promise<void> {
  const day = lagosDay(at);
  try {
    await deps.uow.run(async (r) => {
      if (!(await r.compliance.markLimitNotice(userId, day, "reached"))) return;
      const payload: CompliancePayload = { template: "limit_reached", userId, day, limit: (await limitIsReached(r, userId, at)) ? "reached" : "over" };
      await r.outbox.enqueue({ topic: NOTIFY_COMPLIANCE, key: `limit_reached:${userId}:${day}`, payload });
    });
  } catch (e) {
    deps.logger?.error("limits.notice_failed", {}, e);
  }
}

/**
 * `noteLimitReached`, if the day's money out has reached the person's daily limit now (today's config, their tier).
 * For an answer that decided nothing new, such as a repeated confirm: a notice an earlier try lost is made good,
 * and a marked one is never sent again.
 */
export async function noteLimitIfReached(deps: { uow: UnitOfWork; logger?: Logger | undefined }, userId: string, at: Date): Promise<void> {
  let reached = false;
  try {
    reached = await deps.uow.run((r) => limitIsReached(r, userId, at));
  } catch (e) {
    deps.logger?.error("limits.notice_failed", {}, e);
    return;
  }
  if (reached) await noteLimitReached(deps, userId, at);
}

/**
 * D8, D20: after a credit from outside Settle (never a send, never a cash-out's refund), opens the day's
 * `receive_over_threshold` case if the day's receipts are now over the tier's `inDailyUsd`: once per user and
 * Lagos day, subject the day as `YYYY-MM-DD`. A flag for ops and nothing else: it runs after the credit has
 * committed, in its own transaction, and a failure is reported, never thrown, so it can never undo, hold or
 * delay the money.
 */
export async function noteReceived(
  deps: { uow: UnitOfWork; log: Logger; reporter: ErrorReporter },
  d: { userId: string; depositId: string; amount: Usd; at: Date },
): Promise<void> {
  try {
    await deps.uow.run(async (r) => {
      const profile = await r.accounts.getCashoutProfile(d.userId);
      if (!profile) return;
      const limits = (await r.config.effective("limit_tiers", d.at)).value;
      // The credit's own Lagos day decides, even on a late redelivery: the sum stops at that day's end.
      // It includes this credit (it has committed); `receivedSince` leaves out sends and refunds.
      const dayStart = lagosDayStart(d.at);
      const total = await r.compliance.receivedSince(d.userId, dayStart, new Date(dayStart.getTime() + DAY_MS));
      const receivedBefore = usd(total > d.amount ? total - d.amount : 0n);
      const crossed = (before: Usd, amount: Usd) => receiveCrossesThreshold({ tier: profile.tier, limits, receivedBefore: before, amount });
      // This credit takes the day over; or the day was over already with no notice yet (credits committed side by
      // side each count the other, or an earlier try failed). The notice keeps it to one case a day.
      if (!crossed(receivedBefore, d.amount) && !crossed(usd(0n), receivedBefore)) return;
      const day = lagosDay(d.at);
      if (!(await r.compliance.markReceiveNotice(d.userId, day))) return;
      await r.compliance.openCase({ id: newId(), userId: d.userId, kind: "receive_over_threshold", subjectId: day, openedAt: d.at });
    });
  } catch (e) {
    deps.log.error("deposits.receive_threshold_failed", { depositId: d.depositId }, e);
    deps.reporter.capture(e, { depositId: d.depositId });
  }
}

/**
 * Settings > Limits: the money-out limits of the person's tier as they stand today, every tier's daily limit
 * with what it asks for, the next tier they could verify for, and whether money can leave (`moneyOutStatus`, the
 * gates' own rule). Amounts are micro-USD strings; `resetsAt` is the next Lagos midnight.
 */
export async function limitsView(deps: { uow: UnitOfWork; clock: Clock }, userId: string): Promise<Outcome<LimitsView>> {
  const now = deps.clock.now();
  const config = await resolveConfig(deps.uow, deps.clock);
  const data = await deps.uow.run(async (r) => {
    const profile = await r.accounts.getCashoutProfile(userId);
    return profile ? { profile, used: await moneyOutToday(r, userId, now) } : null;
  });
  if (!data) return refuse("NOT_FOUND", "Not found");
  const { profile, used } = data;
  const limits = config.limits.value;
  const own = tierLimits(limits, profile.tier);
  if (!own) throw new RangeError(`No limits are configured for tier ${profile.tier}`);
  const daily = parseUsd(own.dailyUsd);
  const next = tiersOpenAbove(profile.tier, config.flags.value)[0];
  const status = moneyOutStatus(profile, now);
  const labels = tierLabels(config.flags.value.tier2RequiresBvn);
  return {
    kind: "ok",
    value: {
      tier: profile.tier,
      out: {
        dailyUsd: daily.toString(),
        perTxUsd: parseUsd(own.perTxUsd).toString(),
        usedTodayUsd: used.toString(),
        remainingUsd: (daily > used ? daily - used : 0n).toString(),
        resetsAt: new Date(lagosDayStart(now).getTime() + DAY_MS).toISOString(),
      },
      tiers: ([1, 2, 3] as const).map((t) => ({ tier: t, dailyUsd: parseUsd(tierLimits(limits, t).dailyUsd).toString(), label: labels[t] })),
      next: next === undefined ? null : { tier: next, dailyUsd: parseUsd(tierLimits(limits, next).dailyUsd).toString() },
      moneyOut: { frozen: status.frozen, locked: status.locked, lockedUntil: status.lockedUntil?.toISOString() ?? null },
    },
  };
}
