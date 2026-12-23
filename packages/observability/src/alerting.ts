import type { ErrorReporter, Logger } from "@settle/ports";

/**
 * Error-level log events that are alerts and do not already reach Sentry. Not listed, to avoid double reporting:
 * `payout.needs_review`, `transfer.needs_review`, `transfer.fee_absorbed`, `deposit.needs_review`,
 * `sanctions.list_refused` and `recovery.notice_token_mismatch` call `reporter.capture` beside the log line, and
 * `outbox.on_dead` is logged with `err`, which `createLogger` captures.
 */
export const ALERT_EVENTS: ReadonlySet<string> = new Set([
  "payout.fund_unrecorded",
  "payout.late_watch",
  "compliance.case_opened",
  "notify.security_no_secret",
  "recon.case_opened",
  "recon.case_escalated",
  "recon.run_degraded",
  "kyc.bvn_not_found_spike",
  "admin.passkey_counter_regressed",
  "push.credentials_refused",
  "statement.build_failed",
]);

/**
 * Passes every call to `base`. An `error` call for a listed event with no `err` is also sent to `reporter.message`
 * (a call with `err` is already captured by `createLogger`). A reporter that throws never breaks the caller.
 */
export function alertingLogger(base: Logger, reporter: ErrorReporter, events: ReadonlySet<string> = ALERT_EVENTS): Logger {
  const wrap = (inner: Logger): Logger => ({
    info: (event, fields) => inner.info(event, fields),
    warn: (event, fields) => inner.warn(event, fields),
    error: (event, fields, err) => {
      inner.error(event, fields, err);
      if (err !== undefined || !events.has(event)) return;
      try {
        reporter.message(event, fields);
      } catch {
        // Reporting must never break the caller.
      }
    },
    child: (more) => wrap(inner.child(more)),
  });
  return wrap(base);
}
