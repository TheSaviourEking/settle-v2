import type { ErrorReporter, Logger } from "@settle/ports";
import { alertingLogger } from "./alerting.js";
import { createLogger } from "./logger.js";
import { createSentryReporter, noopReporter } from "./sentry.js";

type EnvLike = { settleEnv: string; sentryDsn?: string | undefined };

/**
 * A process's logger and the reporter behind it: Sentry-backed only when SENTRY_DSN is set. The logger wraps error-level
 * alert events (ALERT_EVENTS) with `reporter.message`, so each reaches Sentry once. Reuse `reporter` rather than building
 * a second one. Tests may inject their own `reporter`.
 */
export function observabilityFromEnv(service: "api" | "worker" | "admin", env: EnvLike, opts: { reporter?: ErrorReporter } = {}): { log: Logger; reporter: ErrorReporter } {
  const reporter = opts.reporter ?? (env.sentryDsn ? createSentryReporter(env.sentryDsn, { service, env: env.settleEnv }) : noopReporter);
  return { log: alertingLogger(createLogger({ service, env: env.settleEnv, reporter }), reporter), reporter };
}

/** The process logger for a composition root (see `observabilityFromEnv`). */
export function loggerFromEnv(service: "api" | "worker" | "admin", env: EnvLike): Logger {
  return observabilityFromEnv(service, env).log;
}
