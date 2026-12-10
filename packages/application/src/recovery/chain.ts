import type { ContactChange, ContactRef } from "@settle/ports";

/** What `ops unfreeze` decides from: the chain of recovery changes around the pressed ones, and what blocks it. */
export type NotMeChain = {
  /** The seeds and every change linked to them by time or by provenance (see `notMeChain`), oldest first (by id). */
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

/** A change's own window: the TTL now, or the one its link was given when it was made, whichever is longer. */
const windowOf = (c: ContactChange, ttlMs: number): number => Math.max(ttlMs, c.notMeExpiresAt.getTime() - c.createdAt.getTime());

const sameContact = (a: ContactRef, b: ContactRef): boolean => a.kind === b.kind && a.value === b.value;

/**
 * The clean-account check behind `ops unfreeze` (ADR 0013). A change's snapshot holds every contact the account had
 * at that moment, so an attacker contact installed by one change rides along in the snapshot of every later one.
 * Presses clean the account only when the changes are undone newest first, each the latest live change at its own
 * press (`notMe` restores only then). So, starting from the seeds (`seedIds`: the pressed changes ops must account
 * for), the chain takes in, until nothing new joins:
 *  - by time: every change of the user made within the window of one already in it, both ways; each change's window
 *    is `max(ttlMs, notMeExpiresAt - createdAt)`, so lowering `notMeTokenTtlSeconds` later never shrinks it;
 *  - by provenance: every older live change whose new contact is in the snapshot of the chain's earliest change,
 *    whatever its age (that contact is on the account once the chain is undone).
 * It is clean only when no change in it is live and none was pressed out of order. Presses at the same instant
 * cannot be ordered, so they count as out of order. Contacts are compared in memory and never returned whole.
 */
export function notMeChain(changes: readonly ContactChange[], seedIds: readonly string[], ttlMs: number, now: Date): NotMeChain {
  const byId = [...changes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const inChain = new Set(seedIds.filter((id) => byId.some((c) => c.id === id)));
  for (let grew = inChain.size > 0; grew; ) {
    grew = false;
    for (const c of byId) {
      if (inChain.has(c.id)) continue;
      const near = byId.some((m) => inChain.has(m.id) && Math.abs(m.createdAt.getTime() - c.createdAt.getTime()) <= Math.max(windowOf(m, ttlMs), windowOf(c, ttlMs)));
      if (near) {
        inChain.add(c.id);
        grew = true;
      }
    }
    const earliest = byId.find((c) => inChain.has(c.id));
    if (!earliest) break;
    for (const q of byId) {
      if (q.id >= earliest.id || inChain.has(q.id) || q.undoneAt !== null) continue;
      if (earliest.oldContacts.some((o) => sameContact(o, q.newContact))) {
        inChain.add(q.id);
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
