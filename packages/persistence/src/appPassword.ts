/** The well-known password local development and the test suites give settle_app_login. */
export const DEV_APP_PASSWORD = "settle_app";

/**
 * The password the migrator gives the app login role when it creates it. DATABASE_APP_PASSWORD
 * when set; the known development password only when NODE_ENV is development or test. Anywhere
 * else an unset value fails fast: a real database must never get a login with a published password.
 */
export function appPasswordFrom(env: Record<string, string | undefined>): string {
  const set = env["DATABASE_APP_PASSWORD"];
  if (set) return set;
  const nodeEnv = env["NODE_ENV"];
  if (nodeEnv === "development" || nodeEnv === "test") return DEV_APP_PASSWORD;
  throw new Error(`DATABASE_APP_PASSWORD is required when NODE_ENV is ${nodeEnv ? `"${nodeEnv}"` : "unset"} (only development and test fall back to a known password)`);
}
