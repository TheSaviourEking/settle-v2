import * as Sentry from "@sentry/node";
import type { ErrorReporter } from "@settle/ports";
import { redact } from "./redact.js";

export const noopReporter: ErrorReporter = { capture: () => {} };

const DROPPED_HEADERS = new Set(["authorization", "cookie", "set-cookie", "x-settle-ticket", "x-settle-test-key"]);
/** Any header that names a credential: tickets, tokens, secrets and `*-key` (API, test and idempotency keys). */
const CREDENTIAL_HEADER = /ticket|token|secret|-key$/;
const dropHeader = (name: string): boolean => DROPPED_HEADERS.has(name) || CREDENTIAL_HEADER.test(name);
const NO_CODE_CONTEXT = new Set(["ContextLines", "LocalVariables", "LocalVariablesAsync"]);
const asRecord = <T>(v: T): T => redact(v) as T;

/** Sentry's `beforeSend`: redacts everything a report can carry and drops credentials outright. */
export function scrubEvent<T extends Sentry.ErrorEvent>(event: T): T {
  if (event.extra) event.extra = asRecord(event.extra);
  if (event.contexts) event.contexts = asRecord(event.contexts);
  if (event.breadcrumbs) event.breadcrumbs = asRecord(event.breadcrumbs);
  if (event.message) event.message = redact(event.message) as string;
  for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = redact(ex.value) as string;
  const req = event.request;
  if (req) {
    // Pay and link URLs can carry amounts, notes and contacts in the query: keep the path only (as the web app does).
    if (req.url) req.url = req.url.replace(/[?#].*$/s, "");
    delete req.query_string;
    delete req.cookies;
    if (req.headers) {
      const kept: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (!dropHeader(k.toLowerCase())) kept[k] = v;
      req.headers = asRecord(kept);
    }
    if (req.data !== undefined) req.data = redact(req.data);
  }
  return event;
}

export type SentryReporterOptions = {
  service: "api" | "worker";
  env: string;
  release?: string;
  /** Tests inject one so nothing leaves the process. */
  transport?: Sentry.NodeOptions["transport"];
};

export function createSentryReporter(dsn: string, opts: SentryReporterOptions): ErrorReporter {
  Sentry.init({
    dsn,
    environment: opts.env,
    ...(opts.release ? { release: opts.release } : {}),
    sendDefaultPii: false,
    // Source lines and local variables in a stack trace can embed secrets: send neither.
    integrations: (defaults) => defaults.filter((i) => !NO_CODE_CONTEXT.has(i.name)),
    beforeSend: scrubEvent,
    ...(opts.transport ? { transport: opts.transport } : {}),
    initialScope: { tags: { service: opts.service } },
  });
  return {
    capture(err, context) {
      Sentry.withScope((scope) => {
        if (context) scope.setExtras(context);
        Sentry.captureException(err);
      });
    },
  };
}
