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

type Payload = { userId: string; month: string };
function payloadOf(msg: OutboxMessage): Payload | null {
  const p = (typeof msg.payload === "object" && msg.payload !== null ? msg.payload : {}) as Record<string, unknown>;
  const { userId, month } = p;
  return typeof userId === "string" && UUID.test(userId) && typeof month === "string" && MONTH.test(month) ? { userId, month } : null;
}

/** The wait before the next try; undefined when there is none: no try left, or it would fall after the send window. */
export function statementRetryInMs(msg: OutboxMessage, now: Date): number | undefined {
  const wait = RETRY_MS[msg.attempts];
  const until = statementSendEnds(payloadOf(msg)?.month ?? "")?.getTime() ?? 0;
  return wait !== undefined && now.getTime() + wait < until ? wait : undefined;
}
/** With no next try the message is dead now, where it is seen. */
export const statementMaxAttempts = (msg: OutboxMessage, now: Date): number => (statementRetryInMs(msg, now) === undefined ? msg.attempts + 1 : STATEMENT_MAX_ATTEMPTS);

/** Messages whose statement is being built, so that a timeout there can be told from one while sending. */
const building = new Set<string>();

/** A dead message whose statement never finished building: the handler could not say so itself. */
export async function statementDead(deps: WorkerDeps, msg: OutboxMessage): Promise<void> {
  const p = payloadOf(msg);
  if (building.delete(msg.id) && p) deps.log.error("statement.build_failed", { ...p, kind: "timeout" });
}

/**
 * Emails one person their month (email only). The message carries the person's id and the month; the switch, the
 * address and the figures are read when it is sent, and after the 7th nothing is. A statement that can't be built is
 * a fault in the books or the code: it alerts and is dead-lettered at once. Any other error while building one (the
 * database, say) is retried, and alerts when the retries run out. A send that definitely failed is retried over hours,
 * never to a time past the send window; one whose outcome is unknown (or that threw) is not sent again, since copies
 * are worse than one possibly missed and the page has it. Only topic, key, the person's id and the month are logged,
 * with an error's class name.
 */
export async function notifyStatement(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const p = payloadOf(msg);
  if (!p) return failWith("malformed notify.statement payload", 1);
  const { userId, month } = p;
  const alert = (kind: string): void => deps.log.error("statement.build_failed", { userId, month, kind });
  const broken = (kind: string): Action => {
    alert(kind);
    return failWith(`statement could not be built: ${kind}`, 1);
  };
  const again = (error: string): Action => {
    const retryInMs = statementRetryInMs(msg, deps.clock.now());
    const maxAttempts = statementMaxAttempts(msg, deps.clock.now());
    return retryInMs === undefined ? failWith(error, maxAttempts) : { do: "fail", error, maxAttempts, retryInMs };
  };
  let notice: StatementNotice;
  building.add(msg.id);
  try {
    notice = await statementNotice(deps, userId, month);
  } catch (e) {
    if (e instanceof StatementError) return broken(e.kind);
    if (statementRetryInMs(msg, deps.clock.now()) === undefined) alert(errorName(e));
    return again(`statement email failed: ${errorName(e)}`);
  } finally {
    building.delete(msg.id);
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
