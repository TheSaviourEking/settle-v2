import { redact } from "@settle/observability/redact";
import type { ErrorEvent } from "@sentry/nextjs";

const asRecord = <T>(v: T): T => redact(v) as T;

/** Pay and receipt URLs carry amounts and notes in the query string: keep the path, drop the rest. */
export function stripQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/** Sentry's `beforeSend` for the web app: redacts what a report carries and drops URLs' query strings and credentials. */
export function scrubWebEvent<T extends ErrorEvent>(event: T): T {
  if (event.extra) event.extra = asRecord(event.extra);
  if (event.contexts) event.contexts = asRecord(event.contexts);
  if (event.message) event.message = redact(event.message) as string;
  for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = redact(ex.value) as string;
  if (event.transaction) event.transaction = stripQuery(event.transaction);
  for (const b of event.breadcrumbs ?? []) {
    if (b.message) b.message = redact(b.message) as string;
    if (b.data) {
      for (const k of ["url", "from", "to"]) {
        if (typeof b.data[k] === "string") b.data[k] = stripQuery(b.data[k]);
      }
      b.data = asRecord(b.data);
    }
  }
  const req = event.request;
  if (req) {
    if (req.url) req.url = stripQuery(req.url);
    delete req.query_string;
    delete req.cookies;
    delete req.headers;
    delete req.data;
  }
  return event;
}
