/** The well-known password local development and the test suites give settle_app_login. */
export const DEV_APP_PASSWORD = "settle_app";
/** The well-known password local development and the test suites give settle_admin_login. */
export const DEV_ADMIN_PASSWORD = "settle_admin";

const MIN_REAL_PASSWORD = 24;

/**
 * A login role's password from `name` in the environment. The variable when set; the known development password
 * only when SETTLE_ENV is local or ci. On staging and production it must be set, must not be a development password,
 * and must be at least 24 characters. An unset or unknown SETTLE_ENV fails: a real database must never get a login
 * with a published password.
 */
function loginPasswordFrom(env: Record<string, string | undefined>, name: string, dev: string): string {
  const settleEnv = env["SETTLE_ENV"];
  const set = env[name];
  if (settleEnv === "local" || settleEnv === "ci") return set || dev;
  if (settleEnv !== "staging" && settleEnv !== "production") {
    throw new Error(`SETTLE_ENV must be local, ci, staging or production (got ${settleEnv ? `"${settleEnv}"` : "unset"})`);
  }
  if (!set) throw new Error(`${name} is required when SETTLE_ENV is ${settleEnv} (only local and ci fall back to a known password)`);
  if (set === DEV_APP_PASSWORD || set === DEV_ADMIN_PASSWORD) throw new Error(`${name} must not be a development password when SETTLE_ENV is ${settleEnv}`);
  if (set.length < MIN_REAL_PASSWORD) throw new Error(`${name} must be at least ${MIN_REAL_PASSWORD} characters when SETTLE_ENV is ${settleEnv}`);
  return set;
}

/** The password the migrator gives the app login role (on every run): DATABASE_APP_PASSWORD, by the rules above. */
export function appPasswordFrom(env: Record<string, string | undefined>): string {
  return loginPasswordFrom(env, "DATABASE_APP_PASSWORD", DEV_APP_PASSWORD);
}

/**
 * The password the migrator gives the admin login role (on every run): DATABASE_ADMIN_PASSWORD, by the same rules,
 * and never the app's: a leaked customer-api credential must not open the admin role.
 */
export function adminPasswordFrom(env: Record<string, string | undefined>): string {
  const admin = loginPasswordFrom(env, "DATABASE_ADMIN_PASSWORD", DEV_ADMIN_PASSWORD);
  if (admin === appPasswordFrom(env)) throw new Error("DATABASE_ADMIN_PASSWORD must differ from DATABASE_APP_PASSWORD");
  return admin;
}
