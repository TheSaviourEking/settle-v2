import { redact } from "@settle/observability/redact";
import type { ErrorEvent } from "@sentry/nextjs";

/** A link's token cut from every string inside, however deep. For what `redact` has already made a plain tree. */
function stripLinkTokens(v: unknown): unknown {
  if (typeof v === "string") return stripLinkToken(v);
  if (Array.isArray(v)) return v.map(stripLinkTokens);
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stripLinkTokens(x)]));
}

const asRecord = <T>(v: T): T => stripLinkTokens(redact(v)) as T;

/** Pay and receipt URLs carry amounts and notes in the query string: keep the path, drop the rest. */
export function stripQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/**
 * Links that carry a token in their query or fragment, wherever they appear in free text, with both cut off: the
 * console's join link (`/admin/join#t=<invite token>`, or an older `?t=` one) and the "It wasn't me" links
 * (`/not-me?t=`, `/not-me/device?t=`). An error message or a breadcrumb may quote the page's URL, and the token must
 * never be reported.
 */
export function stripLinkToken(text: string): string {
  return text.replace(/(\/admin\/join|\/not-me(?:\/device)?)[?#][^\s"'<>]*/g, "$1");
}

const scrubText = (v: string): string => stripLinkToken(redact(v) as string);

/** Sentry's `beforeSend` for the web app: redacts what a report carries and drops URLs' query strings and credentials. */
export function scrubWebEvent<T extends ErrorEvent>(event: T): T {
  if (event.extra) event.extra = asRecord(event.extra);
  if (event.contexts) event.contexts = asRecord(event.contexts);
  const nextjs = event.contexts?.["nextjs"];
  if (typeof nextjs?.["request_path"] === "string") nextjs["request_path"] = stripQuery(nextjs["request_path"]);
  if (event.message) event.message = scrubText(event.message);
  for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = scrubText(ex.value);
  if (event.tags) {
    for (const [k, v] of Object.entries(event.tags)) if (typeof v === "string") event.tags[k] = stripLinkToken(v);
  }
  if (event.transaction) event.transaction = stripQuery(event.transaction);
  for (const b of event.breadcrumbs ?? []) {
    if (b.message) b.message = scrubText(b.message);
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
