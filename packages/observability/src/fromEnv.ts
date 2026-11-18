import type { Logger } from "@settle/ports";
import { createLogger } from "./logger.js";
import { createSentryReporter, noopReporter } from "./sentry.js";

/** The process logger for a composition root: Sentry-backed only when SENTRY_DSN is set. */
export function loggerFromEnv(service: "api" | "worker", env: { settleEnv: string; sentryDsn?: string | undefined }): Logger {
  const reporter = env.sentryDsn ? createSentryReporter(env.sentryDsn, { service, env: env.settleEnv }) : noopReporter;
  return createLogger({ service, env: env.settleEnv, reporter });
}
