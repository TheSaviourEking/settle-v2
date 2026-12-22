import { statementNotice, type StatementNotice } from "@settle/application";
import { StatementError, statementSendEnds } from "@settle/domain";
import type { OutboxMessage } from "@settle/persistence";
import { errorName } from "../log.js";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MINUTE = 60_000;

/** The waits after each failed try: over about fifteen hours, so an outage of the provider passes, in few sends. */
const RETRY_MS = [5 * MINUTE, 30 * MINUTE, 120 * MINUTE, 240 * MINUTE, 480 * MINUTE];
export const STATEMENT_MAX_ATTEMPTS = RETRY_MS.length + 1;
export const statementRetryInMs = (msg: OutboxMessage): number | undefined => RETRY_MS[msg.attempts];

/**
 * Emails one person their month (email only). The message carries the person's id and the month; the switch, the
 * address and the figures are read when it is sent, and after the 7th nothing is. A statement that can't be built is
 * a fault in the books or the code: it alerts and is dead-lettered at once. A send that definitely failed is retried
 * over hours, never to a time past the send window; one whose outcome is unknown (or that threw) is not sent again,
 * since copies are worse than one possibly missed and the page has it. Only topic, key, the person's id and the month are logged.
 */
export async function notifyStatement(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const p = (typeof msg.payload === "object" && msg.payload !== null ? msg.payload : {}) as Record<string, unknown>;
  const { userId, month } = p;
  if (typeof userId !== "string" || !UUID.test(userId) || typeof month !== "string" || !MONTH.test(month)) {
    return failWith("malformed notify.statement payload", 1);
  }
  const broken = (kind: string): Action => {
    deps.log.error("statement.build_failed", { userId, month, kind });
    return failWith(`statement could not be built: ${kind}`, 1);
  };
  const again = (error: string): Action => {
    const wait = statementRetryInMs(msg);
    const until = statementSendEnds(month)?.getTime() ?? 0;
    // No try left, or the next one would fall after the window: dead now, where it is seen.
    if (wait === undefined || deps.clock.now().getTime() + wait >= until) return failWith(error, msg.attempts + 1);
    return { do: "fail", error, maxAttempts: STATEMENT_MAX_ATTEMPTS, retryInMs: wait };
  };
  let notice: StatementNotice;
  try {
    notice = await statementNotice(deps, userId, month);
  } catch (e) {
    return e instanceof StatementError ? broken(e.kind) : again(`statement email failed: ${errorName(e)}`);
  }
  if (!notice.send) {
    // Never queued for a month that has not ended or an account that was not there.
    if (notice.reason === "no_statement") return broken("no_statement");
    deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: notice.reason });
    return complete;
  }
  const mayHaveArrived = (): Action => {
    deps.log.warn("outbox.notify_unknown", { topic: msg.topic, key: msg.key });
    return complete;
  };
  let sent: Awaited<ReturnType<typeof deps.notifier.send>>;
  try {
    sent = await deps.notifier.send({ channel: "email", to: notice.to, template: "monthly_statement", data: notice.data });
  } catch {
    return mayHaveArrived();
  }
  if (sent.kind === "unknown") return mayHaveArrived();
  if (sent.kind === "ok") return complete;
  if (sent.code === "PROVIDER_UNAVAILABLE") return again("sender unavailable");
  deps.log.warn("outbox.notify_rejected", { topic: msg.topic, key: msg.key });
  return complete;
}
