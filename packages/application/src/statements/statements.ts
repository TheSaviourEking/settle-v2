/** The monthly statement: the page's figures, the loop that queues the emails, and what one email says. */
import { formatUsd, usd } from "@settle/contracts";
import { statementDue, statementMonth, statementOf, statementTotals, wholeCents, lagosMonth, type Statement } from "@settle/domain";
import type { Clock, Repos, UnitOfWork } from "@settle/ports";
import { prefsOf } from "../notify/prefs.js";
import { NOTIFY_STATEMENT } from "./queue.js";

export type { Statement } from "@settle/domain";

/** The most statements all workers together queue in a minute, so sending stays within the email provider's limits. */
export const STATEMENT_BATCH = 200;
const STATEMENT_BATCH_GAP_MS = 60_000;

/**
 * One person's statement for `month` ("2026-10"), in micro-USD from the ledger; null when there is none: not a month,
 * not yet ended, or before the account existed. Throws if its rows do not reach the ledger's own closing balance.
 */
export async function statementFor(r: Repos, userId: string, month: string, now: Date): Promise<Statement | null> {
  const createdAt = await r.statements.accountCreatedAt(userId);
  const range = createdAt && statementMonth(month, createdAt, now);
  if (!range) return null;
  const opening = await r.statements.balanceBefore(userId, range.start);
  const statement = statementOf(opening, await r.statements.entries(userId, range.start, range.end));
  if ((await r.statements.balanceBefore(userId, range.end)) !== statement.closing) throw new Error(`statement ${month} does not reconcile for ${userId}`);
  return statement;
}

/**
 * One pass of the statement loop. From 08:00 Lagos on the 1st (or whenever a worker is next up), queues the email of
 * the month just ended for up to 200 people a minute, one message each by its outbox key. Once a pass finds no more,
 * the month is finished: someone who switches statements on later is not sent an old one. Returns how many it queued.
 */
export async function queueStatements(deps: { uow: UnitOfWork; clock: Clock }): Promise<number> {
  const now = deps.clock.now();
  const month = statementDue(now);
  const range = month === null ? null : lagosMonth(month);
  if (!range) return 0;
  const done = `statements.done:${range.month}`;
  return deps.uow.run(async (r) => {
    if ((await r.ops.heartbeats())[done]) return 0;
    if (!(await r.ops.claimSlot("statements.batch", now, STATEMENT_BATCH_GAP_MS))) return 0;
    const userIds = await r.statements.recipients({ topic: NOTIFY_STATEMENT, ...range, limit: STATEMENT_BATCH });
    for (const userId of userIds) {
      await r.outbox.enqueue({ topic: NOTIFY_STATEMENT, key: `statement:${userId}:${range.month}`, payload: { userId, month: range.month } });
    }
    if (userIds.length < STATEMENT_BATCH) await r.ops.heartbeat(done, now);
    return userIds.length;
  });
}

const bare = (micros: bigint): string => formatUsd(usd(micros < 0n ? -micros : micros)).slice(1);
/** A row's amount, or "" for a row the email leaves out. */
const moved = (micros: bigint): string => (micros === 0n ? "" : bare(micros));
const signed = (micros: bigint): string => `${micros < 0n ? "\u2212" : "+"}${bare(micros)}`;

export type StatementNotice =
  | { send: true; to: string; data: Record<string, string> }
  | { send: false; reason: "turned_off" | "no_email" | "no_statement" };

/**
 * What the email says, read when it is sent: the switch, the address and the figures. With "hide amounts" on, no
 * figure leaves at all, so none can reach a subject, a preview line or a lock screen; the page has them.
 */
export async function statementNotice(deps: { uow: UnitOfWork; clock: Clock }, userId: string, month: string): Promise<StatementNotice> {
  return deps.uow.run(async (r): Promise<StatementNotice> => {
    const prefs = await prefsOf(r, userId);
    if (!prefs.statement) return { send: false, reason: "turned_off" };
    const email = (await r.accounts.contactsOf(userId)).find((c) => c.kind === "email");
    if (!email) return { send: false, reason: "no_email" };
    const exact = await statementFor(r, userId, month, deps.clock.now());
    if (!exact) return { send: false, reason: "no_statement" };
    if (prefs.hideAmounts) return { send: true, to: email.value, data: { month, hideAmounts: "true" } };
    const s = wholeCents(exact);
    const totals = statementTotals(s);
    return {
      send: true,
      to: email.value,
      data: {
        month,
        opening: s.opening < 0n ? `\u2212${bare(s.opening)}` : bare(s.opening),
        paidIn: moved(s.paidIn.total),
        paidCount: String(s.paidIn.count),
        people: moved(s.receivedFromPeople),
        cashedOut: moved(s.cashedOut),
        returned: moved(s.cashOutReturned),
        sent: moved(s.sent),
        withdrawn: moved(s.withdrawn),
        fees: moved(s.networkFees),
        brought: s.broughtOver === 0n ? "" : signed(s.broughtOver),
        // Shown whenever Settle made one, even when they cancel out.
        adjustment: s.adjustments === null ? "" : signed(s.adjustments),
        in: bare(totals.in),
        out: bare(totals.out),
        closing: s.closing < 0n ? `\u2212${bare(s.closing)}` : bare(s.closing),
      },
    };
  });
}
