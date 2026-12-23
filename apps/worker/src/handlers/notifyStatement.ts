import { statementNotice, type StatementNotice } from "@settle/application";
import { renderNotification } from "@settle/contracts";
import { StatementError, statementSendEnds } from "@settle/domain";
import type { OutboxMessage } from "@settle/persistence";
import { errorName } from "../log.js";
import { complete, failWith, type Action, type WorkerDeps } from "../types.js";
import { senderUnavailable } from "./afterSend.js";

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

/** What each running handler is doing, so a timeout knows; `givenUp` once it did, and nothing is said twice. */
type Run = { phase: "building" | "sending"; givenUp: boolean };
const runs = new Map<string, Run>();

type Failure = { userId: string; month: string; kind: string };
const alertUnbuilt = (deps: WorkerDeps, f: Failure): void => deps.log.error("statement.build_failed", f);

/** Try again at this topic's pace, or, with no try left, be dead now. */
function again(deps: WorkerDeps, msg: OutboxMessage, error: string): Action {
  const now = deps.clock.now();
  const retryInMs = statementRetryInMs(msg, now);
  const maxAttempts = statementMaxAttempts(msg, now);
  return retryInMs === undefined ? failWith(error, maxAttempts) : { do: "fail", error, maxAttempts, retryInMs };
}

/** It may have reached the person: never sent a second time, since copies are worse than one missed. */
function mayHaveArrived(deps: WorkerDeps, msg: OutboxMessage): Action {
  deps.log.warn("outbox.notify_unknown", { topic: msg.topic, key: msg.key });
  return complete;
}

/**
 * The handler ran out of time. A send that had started may have arrived, so the message is done. A build is tried again,
 * and alerts when no try is left; the handler, still running, then says nothing more.
 */
export function statementTimedOut(deps: WorkerDeps, msg: OutboxMessage): Action {
  const run = runs.get(msg.id);
  if (run) run.givenUp = true;
  if (run?.phase === "sending") return mayHaveArrived(deps, msg);
  const p = payloadOf(msg);
  if (p && statementRetryInMs(msg, deps.clock.now()) === undefined) alertUnbuilt(deps, { ...p, kind: "timeout" });
  return again(deps, msg, "handler timed out");
}

/**
 * Emails one person their month (email only). The message carries the person's id and the month; the switch, the
 * address and the figures are read when it is sent, and after the 7th nothing is. A statement that can't be built is
 * a fault in the books or the code, as is one that can't be rendered: it alerts and is dead-lettered at once. Any other error while building one (the
 * database, say) is retried, and alerts when the retries run out. A send that definitely failed is retried over hours,
 * never to a time past the send window; one whose outcome is unknown (or that threw, or ran out of time)
 * is not sent again, since copies are worse than one possibly missed and the page has it. Only topic, key, the person's id and the month are logged,
 * with an error's class name.
 */
export async function notifyStatement(deps: WorkerDeps, msg: OutboxMessage): Promise<Action> {
  const p = payloadOf(msg);
  if (!p) return failWith("malformed notify.statement payload", 1);
  const { userId, month } = p;
  const run: Run = { phase: "building", givenUp: false };
  const alert = (kind: string): void => {
    if (!run.givenUp) alertUnbuilt(deps, { userId, month, kind });
  };
  const broken = (kind: string): Action => {
    alert(kind);
    return failWith(`statement could not be built: ${kind}`, 1);
  };
  runs.set(msg.id, run);
  try {
    return await buildAndSend();
  } finally {
    if (runs.get(msg.id) === run) runs.delete(msg.id);
  }

  async function buildAndSend(): Promise<Action> {
    let notice: StatementNotice;
    try {
      notice = await statementNotice(deps, userId, month);
    } catch (e) {
      if (e instanceof StatementError) return broken(e.kind);
      if (statementRetryInMs(msg, deps.clock.now()) === undefined) alert(errorName(e));
      return again(deps, msg, `statement email failed: ${errorName(e)}`);
    }
    if (!notice.send) {
      // Never queued for a month that has not ended or an account that was not there.
      if (notice.reason === "no_statement") return broken("no_statement");
      deps.log.info("outbox.notify_skipped", { topic: msg.topic, key: msg.key, reason: notice.reason });
      return complete;
    }
    // Rendered here first, though the notifier renders it again: what fails here was never sent, and is a fault of ours.
    try {
      renderNotification("monthly_statement", notice.data, { app: deps.webOrigin, site: deps.siteOrigin });
    } catch {
      return broken("render");
    }
    // Given up on while it was building: another try has it now.
    if (run.givenUp) return complete;
    run.phase = "sending";
    let sent: Awaited<ReturnType<typeof deps.notifier.send>>;
    try {
      sent = await deps.notifier.send({ channel: "email", to: notice.to, template: "monthly_statement", data: notice.data });
    } catch {
      return mayHaveArrived(deps, msg);
    }
    if (run.givenUp) return complete;
    if (sent.kind === "unknown") return mayHaveArrived(deps, msg);
    if (sent.kind === "ok") return complete;
    if (senderUnavailable(sent)) return again(deps, msg, "sender unavailable");
    deps.log.warn("outbox.notify_rejected", { topic: msg.topic, key: msg.key });
    return complete;
  }
}
