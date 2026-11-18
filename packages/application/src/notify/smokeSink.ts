import type { Notifier } from "@settle/ports";

/** Recipients the staging smoke test signs up with. Reserved: `.test` is never a deliverable domain. */
export const SMOKE_RECIPIENT_SUFFIX = "@smoke.settle.test";

/**
 * The sink exists only where test routes are on, the providers are fakes (so the fake store exists) and
 * the deployment is not production. Production never enables it, whatever else is set.
 */
export function smokeSinkEnabled(e: { settleEnv: string; enableTestRoutes: boolean; providers: "fake" | "real" }): boolean {
  return e.settleEnv !== "production" && e.enableTestRoutes && e.providers === "fake";
}

/**
 * Sends notifications to smoke recipients to `fake` (readable through /_test/last-code) and every other
 * recipient to `real`. A smoke recipient therefore never reaches a real provider, and nobody else lands
 * in the fake store.
 */
export function withSmokeSink(fake: Notifier, real: Notifier): Notifier {
  return { send: (m) => (m.to.toLowerCase().endsWith(SMOKE_RECIPIENT_SUFFIX) ? fake.send(m) : real.send(m)) };
}
