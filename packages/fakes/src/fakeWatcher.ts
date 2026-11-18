import { ok } from "@settle/contracts";
import type { Chain } from "@settle/contracts";
import type { AddressWatcher } from "@settle/ports";

export type FakeWatcher = AddressWatcher & {
  /** Addresses registered for `chain`, in first-watched order, without duplicates. */
  watched(chain: Chain): string[];
};

/** In-memory: records what it was asked to watch. Adding a watched address again is a no-op, as upstream. */
export function createFakeWatcher(): FakeWatcher {
  const byChain = new Map<Chain, string[]>();
  return {
    async watch(chain, addresses) {
      const list = byChain.get(chain) ?? [];
      for (const a of addresses) if (!list.includes(a)) list.push(a);
      byChain.set(chain, list);
      return ok(undefined);
    },
    watched: (chain) => [...(byChain.get(chain) ?? [])],
  };
}
