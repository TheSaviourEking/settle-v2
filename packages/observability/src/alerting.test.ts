import type { ErrorReporter, Logger } from "@settle/ports";
import { describe, expect, it, vi } from "vitest";
import { ALERT_EVENTS, alertingLogger } from "./alerting.js";
import { createLogger } from "./logger.js";

function setup(reporterOver: Partial<ErrorReporter> = {}) {
  const lines: string[] = [];
  const messages: Array<{ event: string; context: Record<string, unknown> | undefined }> = [];
  const captured: unknown[] = [];
  const reporter: ErrorReporter = {
    capture: (err) => void captured.push(err),
    message: (event, context) => void messages.push({ event, context }),
    ...reporterOver,
  };
  const base = createLogger({ service: "worker", env: "ci", sink: (l) => void lines.push(l), reporter });
  return { lines, messages, captured, reporter, log: alertingLogger(base, reporter) };
}

describe("alertingLogger", () => {
  it("sends a listed error event to the reporter once", () => {
    const { log, messages, lines } = setup();
    log.error("compliance.case_opened", { caseId: "c1" });
    expect(messages).toEqual([{ event: "compliance.case_opened", context: { caseId: "c1" } }]);
    expect(lines).toHaveLength(1);
  });

  it("an unlisted error event and a listed warn event are not sent", () => {
    const { log, messages, lines } = setup();
    log.error("something.else", { a: 1 });
    log.warn("compliance.case_opened", { a: 1 });
    log.info("compliance.case_opened", { a: 1 });
    expect(messages).toEqual([]);
    expect(lines).toHaveLength(3);
  });

  it("a listed event logged with err is reported once", () => {
    const { log, messages, captured } = setup();
    log.error("payout.late_watch", { id: "p" }, new Error("boom"));
    expect(captured).toHaveLength(1);
    expect(messages).toEqual([]);
  });

  it("a child logger keeps alerting", () => {
    const { log, messages } = setup();
    log.child({ requestId: "r" }).error("recon.run_degraded", { n: 1 });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.context).toEqual({ n: 1 });
  });

  it("no event that already calls reporter.capture is in ALERT_EVENTS", () => {
    for (const e of ["payout.needs_review", "transfer.needs_review", "transfer.fee_absorbed", "deposit.needs_review", "sanctions.list_refused", "recovery.notice_token_mismatch", "outbox.on_dead"]) {
      expect(ALERT_EVENTS.has(e)).toBe(false);
    }
    for (const e of ["payout.fund_unrecorded", "payout.late_watch", "compliance.case_opened", "notify.security_no_secret", "recon.case_opened", "recon.case_escalated", "recon.run_degraded", "kyc.bvn_not_found_spike", "admin.passkey_counter_regressed", "statement.build_failed"]) {
      expect(ALERT_EVENTS.has(e)).toBe(true);
    }
  });

  it("a throwing reporter never breaks the log call", () => {
    const { log, lines } = setup({ message: () => { throw new Error("down"); } });
    expect(() => log.error("recon.run_degraded", {})).not.toThrow();
    expect(lines).toHaveLength(1);
  });

  it("is a Logger", () => {
    const { log } = setup();
    const l: Logger = log;
    expect(typeof l.child).toBe("function");
  });
});

describe("loggerFromEnv", () => {
  it("loggerFromEnv(admin, ...) returns an alerting logger", async () => {
    const { loggerFromEnv, observabilityFromEnv } = await import("./fromEnv.js");
    const messages: string[] = [];
    const reporter: ErrorReporter = { capture: () => {}, message: (e) => void messages.push(e) };
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      observabilityFromEnv("admin", { settleEnv: "ci" }, { reporter }).log.error("admin.passkey_counter_regressed", {});
      expect(messages).toEqual(["admin.passkey_counter_regressed"]);
      expect(() => loggerFromEnv("admin", { settleEnv: "ci" }).error("admin.passkey_counter_regressed", {})).not.toThrow();
    } finally {
      out.mockRestore();
    }
  });
});
