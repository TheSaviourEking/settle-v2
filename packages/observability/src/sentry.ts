import * as Sentry from "@sentry/node";
import type { ErrorReporter } from "@settle/ports";
import { redact } from "./redact.js";

export const noopReporter: ErrorReporter = { capture: () => {}, message: () => {} };

const DROPPED_HEADERS = new Set(["authorization", "cookie", "set-cookie", "x-settle-ticket", "x-settle-test-key"]);
/** Any header that names a credential: tickets, tokens, secrets and `*-key` (API, test and idempotency keys). */
const CREDENTIAL_HEADER = /ticket|token|secret|-key$/;
const dropHeader = (name: string): boolean => DROPPED_HEADERS.has(name) || CREDENTIAL_HEADER.test(name);
const NO_CODE_CONTEXT = new Set(["ContextLines", "LocalVariables", "LocalVariablesAsync"]);
const asRecord = <T>(v: T): T => redact(v) as T;

const stripQuery = (url: string): string => url.replace(/[?#].*$/s, "");
/** Free text can embed URLs: cut each one's query and fragment. */
const stripUrlsIn = (text: string): string => text.replace(/\bhttps?:\/\/[^\s"'<>]+/g, stripQuery);

/**
 * Keys under which Sentry copies a URL's query or fragment on its own (outgoing fetch and http breadcrumbs, and span
 * attributes). Sentry filters only credential-like parameter names there, so a name or a date of birth an outgoing
 * identity check sends in its query would pass. They are dropped whole.
 */
const QUERY_KEYS = ["http.query", "http.fragment", "url.query", "url.fragment"];
/** Keys that hold a whole URL: kept, without the query and fragment. */
const URL_KEYS = ["url", "to", "from", "url.full", "http.url"];

/** Drops every query and fragment a breadcrumb's or a span's data can carry. */
function stripUrlData(data: Record<string, unknown>): void {
  for (const k of QUERY_KEYS) Reflect.deleteProperty(data, k);
  for (const k of URL_KEYS) {
    const v = data[k];
    if (typeof v === "string") data[k] = stripQuery(v);
  }
}

/** Sentry's `beforeBreadcrumb`: navigation, fetch and console breadcrumbs carry URLs whose queries hold amounts, notes, contacts, names and dates of birth. */
export function scrubBreadcrumb<T extends Sentry.Breadcrumb>(crumb: T): T {
  if (crumb.message) crumb.message = redact(stripUrlsIn(crumb.message)) as string;
  if (crumb.data) {
    stripUrlData(crumb.data);
    crumb.data = asRecord(crumb.data);
  }
  return crumb;
}

/** Sentry's `beforeSend`: redacts everything a report can carry and drops credentials outright. */
export function scrubEvent<T extends Sentry.ErrorEvent>(event: T): T {
  if (event.extra) event.extra = asRecord(event.extra);
  if (event.contexts) event.contexts = asRecord(event.contexts);
  // Breadcrumbs pass `beforeBreadcrumb` when recorded; scrubbed again here, so none that skipped it can leak a query.
  if (event.breadcrumbs) event.breadcrumbs = asRecord(event.breadcrumbs.map((b) => scrubBreadcrumb(b)));
  if (event.message) event.message = redact(event.message) as string;
  for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = asRecord({ name: ex.type, message: ex.value }).message;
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

/**
 * Sentry's `beforeSendTransaction`: a transaction carries the same request and extras as an error event, and its
 * spans (outgoing fetches included) carry URLs and queries in their descriptions and data.
 */
export function scrubTransaction<T extends Sentry.Event>(event: T): T {
  const trace = event.contexts?.trace;
  if (trace?.data) stripUrlData(trace.data);
  for (const span of event.spans ?? []) {
    if (span.description) span.description = stripUrlsIn(span.description);
    if (span.data) {
      stripUrlData(span.data);
      span.data = asRecord(span.data);
    }
  }
  scrubEvent(event as unknown as Sentry.ErrorEvent);
  if (event.transaction) event.transaction = stripQuery(event.transaction);
  return event;
}

export type SentryReporterOptions = {
  service: "api" | "worker" | "admin";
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
    beforeBreadcrumb: scrubBreadcrumb,
    beforeSendTransaction: scrubTransaction,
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
    message(event, context) {
      // The event is the fingerprint: every occurrence of one alert groups into one issue.
      Sentry.captureMessage(event, { level: "error", fingerprint: [event], tags: { alert: "true" }, ...(context ? { extra: context } : {}) });
    },
  };
}
