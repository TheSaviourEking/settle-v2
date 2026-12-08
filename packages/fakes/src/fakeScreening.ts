import { normalizeAddress, ok, type Chain } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { ScreeningProvider } from "@settle/ports";
import { storeFor, type FakeStore } from "./store.js";

export const FAKE_SCREENING_NS = "screening-blocked";

export type FakeScreening = ScreeningProvider & {
  /** Test hook: from now on `screenAddress` answers blocked for this address. */
  block(address: string, chain?: Chain): Promise<void>;
  /** Test hook: undoes `block` (the store keeps every entry, so it is set to not blocked). */
  unblock(address: string, chain?: Chain): Promise<void>;
};

const keyOf = (chain: Chain, address: string): string => `${chain}:${normalizeAddress(chain, address)}`;

/** Clear unless the address is in the fake store's blocked list (shared by the api and the worker). */
export function createFakeScreening(opts: { db?: Db; store?: FakeStore } = {}): FakeScreening {
  const store = opts.store ?? storeFor(opts.db);
  return {
    manifest: { provider: "fake", chains: ["base"] },
    async screenAddress({ chain, address }) {
      const blocked = await store.get<boolean>(FAKE_SCREENING_NS, keyOf(chain, address));
      return ok({ result: blocked ? ("blocked" as const) : ("clear" as const) });
    },
    async block(address, chain = "base") {
      await store.put(FAKE_SCREENING_NS, keyOf(chain, address), true);
    },
    async unblock(address, chain = "base") {
      await store.put(FAKE_SCREENING_NS, keyOf(chain, address), false);
    },
  };
}
