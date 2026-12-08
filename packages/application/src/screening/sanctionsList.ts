import { normalizeAddress, ok, unknown } from "@settle/contracts";
import type { Logger, ScreeningProvider, UnitOfWork } from "@settle/ports";
import { normalizeSanctionedAddress } from "./sanctionsRefresh.js";

/** A list not confirmed against the source for longer than this answers `unknown`: withdrawals fail closed (D2). */
export const SANCTIONS_MAX_AGE_MS = 48 * 3_600_000;
/** How far in the future a check may seem (a database clock that stepped back) before the list counts as stale. */
export const SANCTIONS_CLOCK_SKEW_MS = 5 * 60_000;
export const SANCTIONS_LIST_EMPTY = "sanctions list empty";
export const SANCTIONS_LIST_STALE = "sanctions list stale";

/**
 * Address screening from our own copy of the sanctions list (D2). It takes no clock: the list's age is read on the
 * database clock (R7).
 *  - no list stored → `unknown(SANCTIONS_LIST_EMPTY)`;
 *  - last confirmed more than 48 h ago, more than 5 min in the future, or of an age that is not a number →
 *    `unknown(SANCTIONS_LIST_STALE)`;
 *  - otherwise the address, in the list's stored form, is `blocked` if listed (under any symbol: an address listed
 *    for ETH is blocked on base and bsc too) and `clear` if not;
 *  - a database error → `unknown`.
 */
export function createSanctionsListScreening(deps: { uow: UnitOfWork; log: Logger }): Pick<ScreeningProvider, "manifest" | "screenAddress"> {
  return {
    manifest: { provider: "sanctions-list", chains: ["base", "ethereum", "bsc", "solana"] },
    async screenAddress({ chain, address }) {
      try {
        return await deps.uow.run(async (r) => {
          const state = await r.sanctions.state();
          if (!state) return unknown(SANCTIONS_LIST_EMPTY);
          // Fails closed on an age that is negative past the skew, or not a number at all.
          if (!(state.ageMs >= -SANCTIONS_CLOCK_SKEW_MS && state.ageMs <= SANCTIONS_MAX_AGE_MS)) return unknown(SANCTIONS_LIST_STALE);
          const listed = await r.sanctions.isListed(normalizeSanctionedAddress(normalizeAddress(chain, address)));
          return ok({ result: listed ? ("blocked" as const) : ("clear" as const) });
        });
      } catch (e) {
        // The address is never logged.
        deps.log.warn("sanctions.screen_failed", { chain, errorName: e instanceof Error ? e.name : "Error" });
        return unknown("sanctions list unreadable");
      }
    },
  };
}

/** One screening provider from two halves: `screenPerson` from `person`, `screenAddress` (and the manifest) from `address`. */
export function joinScreening(person: Pick<ScreeningProvider, "screenPerson">, address: Pick<ScreeningProvider, "manifest" | "screenAddress">): ScreeningProvider {
  return {
    manifest: address.manifest,
    screenAddress: (i) => address.screenAddress(i),
    screenPerson: (i) => person.screenPerson(i),
  };
}
