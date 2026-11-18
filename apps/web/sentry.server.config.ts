import * as Sentry from "@sentry/nextjs";
import { scrubWebEvent } from "./lib/sentryScrub";

const dsn = process.env["SENTRY_DSN"];
if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env["SETTLE_ENV"] ?? "unknown",
    sendDefaultPii: false,
    tracesSampleRate: 0,
    beforeSend: scrubWebEvent,
  });
}
