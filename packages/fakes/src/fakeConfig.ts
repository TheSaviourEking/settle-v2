import type { FeatureFlags } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import { storeFor } from "./store.js";

export type FakeFlagOverlay = {
  /** The flags a test has set; empty until it sets one. */
  flags(): Promise<Partial<FeatureFlags>>;
  /** Merges `patch` into the stored overlay. */
  set(patch: Partial<FeatureFlags>): Promise<Partial<FeatureFlags>>;
  /** Clears the overlay: every flag reads from `config_versions` again. Tests call it after setting one. */
  reset(): Promise<void>;
};

const NS = "config-overlay";
const KEY = "feature_flags";

/** Feature-flag overrides in the fake store, shared by the api and the worker (same database). The fake surface only. */
export function createFakeFlagOverlay(opts: { db?: Db } = {}): FakeFlagOverlay {
  const store = storeFor(opts.db);
  const flags = async (): Promise<Partial<FeatureFlags>> => (await store.get<Partial<FeatureFlags>>(NS, KEY)) ?? {};
  return {
    flags,
    // One writer at a time, so two patches never lose each other's keys.
    set: (patch) =>
      store.lock(`${NS}:${KEY}`, async () => {
        const next = { ...(await flags()), ...patch };
        await store.put(NS, KEY, next);
        return next;
      }),
    reset: () => store.lock(`${NS}:${KEY}`, () => store.put(NS, KEY, {})),
  };
}
