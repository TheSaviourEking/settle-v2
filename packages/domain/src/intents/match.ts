import type { Usd } from "@settle/contracts";

export type OpenIntent = { id: string; amount: Usd; createdAt: Date; expiresAt: Date };

/**
 * The oldest intent whose amount equals the deposit's exactly and whose window contains the
 * deposit time (`createdAt <= at <= expiresAt`, both inclusive), or null. Ties on `createdAt`
 * go to the smaller id, so the result never depends on input order.
 */
export function matchIntent(open: ReadonlyArray<OpenIntent>, deposit: { amount: Usd; at: Date }): string | null {
  const at = deposit.at.getTime();
  let best: OpenIntent | null = null;
  for (const i of open) {
    if (i.amount !== deposit.amount) continue;
    if (i.createdAt.getTime() > at || at > i.expiresAt.getTime()) continue;
    if (
      best === null ||
      i.createdAt.getTime() < best.createdAt.getTime() ||
      (i.createdAt.getTime() === best.createdAt.getTime() && i.id < best.id)
    ) {
      best = i;
    }
  }
  return best?.id ?? null;
}
