import type { ContactChange } from "@settle/ports";

/** What `ops unfreeze` decides from: the chain of recovery changes around the pressed ones, and what blocks it. */
export type NotMeChain = {
  /** The pressed changes and every change within the not-me TTL of one in it, both ways, oldest first (by id). */
  chain: ContactChange[];
  /** The chain's oldest change: its snapshot is the contacts to call, and the account's once the chain is clean. */
  earliest: ContactChange | null;
  /** (a) Changes in the chain still live (not undone), newest first: each installed a contact the account may carry. */
  live: ContactChange[];
  /** Whether every live change's not-me link still works (`notMeExpiresAt > now`): only then can the owner fix (a). */
  linksWork: boolean;
  /**
   * (b) Undone changes in the chain that restored nothing at their press: a newer change was live then (its id is
   * greater and it is still live, or was undone at or after the press). No press can fix this.
   */
  outOfOrder: ContactChange[];
  /** Neither (a) nor (b). */
  clean: boolean;
};

/**
 * The clean-account check behind `ops unfreeze` (ADR 0013). A change's snapshot holds every contact the account had
 * at that moment, so an attacker contact installed by one change rides along in the snapshot of every later one.
 * Presses clean the account only when the changes are undone newest first, each the latest live change at its own
 * press (`notMe` restores only then). So, starting from the pressed changes (`pressedIds`, the subjects of the open
 * `not_me` cases), the chain takes in every change of the user made within `ttlMs` (`notMeTokenTtlSeconds`) of one
 * already in it, in both directions, until nothing new joins; and it is clean only when no change in it is live and
 * none was pressed out of order. Presses at the same instant cannot be ordered, so they count as out of order.
 */
export function notMeChain(changes: readonly ContactChange[], pressedIds: readonly string[], ttlMs: number, now: Date): NotMeChain {
  const byId = [...changes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const inChain = new Set(pressedIds.filter((id) => byId.some((c) => c.id === id)));
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of byId) {
      if (inChain.has(c.id)) continue;
      const near = byId.some((m) => inChain.has(m.id) && Math.abs(m.createdAt.getTime() - c.createdAt.getTime()) <= ttlMs);
      if (near) {
        inChain.add(c.id);
        grew = true;
      }
    }
  }
  const chain = byId.filter((c) => inChain.has(c.id));
  const live = chain.filter((c) => c.undoneAt === null).reverse();
  const outOfOrder = chain.filter(
    (p) => p.undoneAt !== null && byId.some((q) => q.id > p.id && (q.undoneAt === null || q.undoneAt.getTime() >= (p.undoneAt?.getTime() ?? 0))),
  );
  return {
    chain,
    earliest: chain[0] ?? null,
    live,
    linksWork: live.every((c) => c.notMeExpiresAt.getTime() > now.getTime()),
    outOfOrder,
    clean: live.length === 0 && outOfOrder.length === 0,
  };
}
