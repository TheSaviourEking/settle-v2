import type { FeatureFlags } from "@settle/contracts";
import type { UnitOfWork } from "@settle/ports";

/**
 * Feature flags a test may override on the fake surface. Only the fake composition ever supplies one;
 * the real composition never does, so production flags come from `config_versions` alone.
 */
export type FlagOverlay = { flags(): Promise<Partial<FeatureFlags>> };

/**
 * A unit of work whose reads of `feature_flags` (resolveConfig, confirm, the worker's initiate) see
 * the overlay's values on top of the stored version. Nothing is written: the version number stays the
 * stored one, every other kind and every write passes through untouched.
 */
export function withFlagOverlay(uow: UnitOfWork, overlay: FlagOverlay): UnitOfWork {
  return {
    run: (fn) =>
      uow.run(async (r) =>
        fn({
          ...r,
          config: {
            ...r.config,
            effective: async (kind, at) => {
              const stored = await r.config.effective(kind, at);
              if (kind !== "feature_flags") return stored;
              return { version: stored.version, value: { ...stored.value, ...(await overlay.flags()) } } as typeof stored;
            },
          },
        }),
      ),
  };
}
