/** The well-known password local development and the test suites give settle_app_login. */
export const DEV_APP_PASSWORD = "settle_app";

const MIN_REAL_PASSWORD = 24;

/**
 * The password the migrator gives the app login role (on every run). DATABASE_APP_PASSWORD when
 * set; the known development password only when SETTLE_ENV is local or ci. On staging and
 * production it must be set, must not be the development password, and must be at least 24
 * characters. An unset or unknown SETTLE_ENV fails: a real database must never get a login with
 * a published password.
 */
export function appPasswordFrom(env: Record<string, string | undefined>): string {
  const settleEnv = env["SETTLE_ENV"];
  const set = env["DATABASE_APP_PASSWORD"];
  if (settleEnv === "local" || settleEnv === "ci") return set || DEV_APP_PASSWORD;
  if (settleEnv !== "staging" && settleEnv !== "production") {
    throw new Error(`SETTLE_ENV must be local, ci, staging or production (got ${settleEnv ? `"${settleEnv}"` : "unset"})`);
  }
  if (!set) throw new Error(`DATABASE_APP_PASSWORD is required when SETTLE_ENV is ${settleEnv} (only local and ci fall back to a known password)`);
  if (set === DEV_APP_PASSWORD) throw new Error(`DATABASE_APP_PASSWORD must not be the development password when SETTLE_ENV is ${settleEnv}`);
  if (set.length < MIN_REAL_PASSWORD) throw new Error(`DATABASE_APP_PASSWORD must be at least ${MIN_REAL_PASSWORD} characters when SETTLE_ENV is ${settleEnv}`);
  return set;
}
