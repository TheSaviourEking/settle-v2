import * as Sentry from "@sentry/nextjs";
import { scrubWebEvent } from "./lib/sentryScrub";

// The DSN is public by design; it is inlined at build time (a build arg of the web image).
const dsn = process.env["NEXT_PUBLIC_SENTRY_DSN"];
if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env["NEXT_PUBLIC_SETTLE_ENV"] ?? "unknown",
    sendDefaultPii: false,
    tracesSampleRate: 0,
    // Session replay stays off: pages show balances, names and bank details.
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    beforeSend: scrubWebEvent,
  });
}
