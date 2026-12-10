import { unknown } from "@settle/contracts";
import type { ScreeningProvider } from "@settle/ports";

/** The launch screening provider: none is chosen, so every check is `unknown` and withdrawals fail closed. */
export function createUnconfiguredScreening(): ScreeningProvider {
  return {
    manifest: { provider: "unconfigured", chains: [] },
    async screenAddress() {
      return unknown("no screening provider configured");
    },
    async screenPerson() {
      return unknown("no screening provider configured");
    },
  };
}
