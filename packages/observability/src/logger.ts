import type { ErrorReporter, Logger } from "@settle/ports";
import { redact } from "./redact.js";
import { noopReporter } from "./sentry.js";

export type LoggerOptions = {
  service: "api" | "worker" | "admin";
  env: string;
  /** One JSON line per call. Defaults to stdout. */
  sink?: (line: string) => void;
  reporter?: ErrorReporter;
};

const stdout = (line: string): void => {
  console.log(line);
};

const className = (e: unknown): string => (e instanceof Error ? (e.constructor.name || e.name) : typeof e);

export function createLogger(opts: LoggerOptions): Logger {
  const sink = opts.sink ?? stdout;
  const reporter = opts.reporter ?? noopReporter;

  const build = (bound: Record<string, unknown>): Logger => {
    const write = (level: "info" | "warn" | "error", event: string, fields: Record<string, unknown> | undefined, extra?: Record<string, unknown>): void => {
      const safe = redact({ ...bound, ...fields }) as Record<string, unknown>;
      // Reserved keys last so a field can never overwrite them.
      sink(JSON.stringify({ ...safe, ...extra, ts: new Date().toISOString(), level, service: opts.service, env: opts.env, event }));
    };
    return {
      info: (event, fields) => write("info", event, fields),
      warn: (event, fields) => write("warn", event, fields),
      error: (event, fields, err) => {
        if (err === undefined) return write("error", event, fields);
        const message = redact(err instanceof Error ? err.message : String(err));
        write("error", event, fields, { errorName: className(err), errorMessage: message });
        try {
          reporter.capture(err, { event, ...bound, ...fields });
        } catch {
          // Reporting must never break the caller.
        }
      },
      child: (more) => build({ ...bound, ...more }),
    };
  };
  return build({});
}
