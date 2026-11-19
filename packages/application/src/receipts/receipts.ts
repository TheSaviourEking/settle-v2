import { isSerial } from "@settle/domain";
import type { Usd } from "@settle/contracts";
import type { ActivityCursor, PublicReceipt, UnitOfWork } from "@settle/ports";
import { displayStatus, type PayoutStatus } from "../payouts/read.js";

export type ReceiptDeps = { uow: UnitOfWork };
export type { ActivityCursor, PublicReceipt } from "@settle/ports";

/**
 * One line of the user's activity: money received (a receipt) or a cash-out ("Cash out to GTBank ···6789",
 * shown as a minus). `serial` is the receipt's or the payout's.
 */
export type ActivityItem = {
  kind: "received" | "cash_out";
  serial: string;
  amount: Usd;
  /** As stated by the payer; always null for a cash-out. */
  payerName: string | null;
  /** What a cash-out says; null for money received. */
  label: string | null;
  /** What the person is told about a cash-out (a failed or returned one is `back_in_balance`: no deduction); null for money received. */
  status: PayoutStatus | null;
  createdAt: Date;
};

/** Most recent receipts returned by one listActivity call. */
export const ACTIVITY_LIMIT = 100;

/**
 * Public: anyone with the serial may read it. Exactly the public fields, picked explicitly so a
 * wider repo row can never leak ids, addresses, hashes or bank details. Null if unknown or malformed.
 */
export async function getReceipt(deps: ReceiptDeps, serial: string): Promise<PublicReceipt | null> {
  const s = serial.trim().toUpperCase();
  if (!isSerial(s)) return null;
  const r = await deps.uow.run((repos) => repos.deposits.findReceipt(s));
  if (!r) return null;
  return {
    serial: r.serial,
    amount: r.amount,
    payerName: r.payerName,
    recipient: { username: r.recipient.username, displayName: r.recipient.displayName },
    createdAt: r.createdAt,
  };
}

/** Orders by (createdAt, serial), the cursor's order. */
const byPosition = (a: ActivityItem, b: ActivityItem): number =>
  a.createdAt.getTime() - b.createdAt.getTime() || (a.serial < b.serial ? -1 : a.serial > b.serial ? 1 : 0);

/**
 * The user's credited deposits (one receipt each) and cash-outs, at most `limit` (default and maximum
 * ACTIVITY_LIMIT). Without `after`: the newest, by (createdAt, serial) descending. With `after`: those
 * after that position, ascending, so a client pages forward by passing the last item's
 * `{ at: createdAt, serial }` and never skips or repeats an item, even when several share a createdAt.
 */
export async function listActivity(
  deps: ReceiptDeps,
  userId: string,
  after?: ActivityCursor,
  limit: number = ACTIVITY_LIMIT,
): Promise<ActivityItem[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
  const opts = { ...(after ? { after } : {}), limit: Math.min(limit, ACTIVITY_LIMIT) };
  // Each source returns its own first `limit` in the requested order, so the merged first `limit` is exact.
  const { received, cashOuts } = await deps.uow.run(async (r) => ({
    received: await r.deposits.listReceipts(userId, opts),
    cashOuts: await r.payouts.listForActivity(userId, opts),
  }));
  const items: ActivityItem[] = [
    ...received.map((i): ActivityItem => ({ kind: "received", serial: i.serial, amount: i.amount, payerName: i.payerName, label: null, status: null, createdAt: i.createdAt })),
    ...cashOuts.map((i): ActivityItem => ({ kind: "cash_out", serial: i.serial, amount: i.amount, payerName: null, label: `Cash out to ${i.bankLabel}`, status: displayStatus(i.state, false), createdAt: i.createdAt })),
  ];
  items.sort(after ? byPosition : (a, b) => byPosition(b, a));
  return items.slice(0, opts.limit);
}
