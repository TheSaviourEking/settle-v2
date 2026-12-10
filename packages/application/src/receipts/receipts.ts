import { isSerial } from "@settle/domain";
import type { Usd } from "@settle/contracts";
import type { ActivityCursor, PublicReceipt, UnitOfWork } from "@settle/ports";
import { displayStatus, type PayoutStatus } from "../payouts/read.js";
import { transferStatus, transferTotal, type TransferStatus } from "../transfers/read.js";

export type ReceiptDeps = { uow: UnitOfWork };
export type { ActivityCursor, PublicReceipt } from "@settle/ports";

/**
 * One line of the user's activity: money received (a receipt), a cash-out ("Cash out to GTBank ···6789"), a send
 * ("Sent to Tunde") or a withdrawal ("Sent to a saved address ···ab34"); the last three are shown as a minus. `serial`
 * is the receipt's, the payout's or the transfer's.
 */
export type ActivityItem = {
  kind: "received" | "cash_out" | "sent" | "withdrawal";
  serial: string;
  /** Money received: the amount. A send or withdrawal: what the sender paid (amount + network cost), or the attempted amount once it failed. */
  amount: Usd;
  /** As stated by the payer (the sender's name for a received send); always null for money out. */
  payerName: string | null;
  /** "From @ada" for a received send; what a cash-out, send or withdrawal says; null for any other receipt. Never a full address. */
  label: string | null;
  /** What the person is told about money out (a failed or returned one is `back_in_balance`: no deduction); null for money received. */
  status: PayoutStatus | TransferStatus | null;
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
  const { received, cashOuts, transfers } = await deps.uow.run(async (r) => ({
    received: await r.deposits.listReceipts(userId, opts),
    cashOuts: await r.payouts.listForActivity(userId, opts),
    transfers: await r.transfers.listForActivity(userId, opts),
  }));
  const items: ActivityItem[] = [
    ...received.map(
      (i): ActivityItem => ({
        kind: "received",
        serial: i.serial,
        amount: i.amount,
        // A send's receipt names its sender even if the payer name was not filled in.
        payerName: i.payerName ?? i.from?.displayName ?? null,
        label: i.from ? `From @${i.from.username}` : null,
        status: null,
        createdAt: i.createdAt,
      }),
    ),
    ...transfers.map(
      (i): ActivityItem => ({
        kind: i.kind === "send" ? "sent" : "withdrawal",
        serial: i.serial,
        // A failed transfer shows the amount that was attempted (it cost nothing: `back_in_balance`); otherwise what was paid.
        amount: i.state === "failed" ? i.amountUsd : transferTotal(i),
        payerName: null,
        label: i.kind === "send" ? `Sent to ${i.recipientDisplayName ?? ""}`.trimEnd() : `Sent to a saved address ···${i.toAddress.slice(-4)}`,
        status: transferStatus(i.state),
        createdAt: i.createdAt,
      }),
    ),
    ...cashOuts.map((i): ActivityItem => ({ kind: "cash_out", serial: i.serial, amount: i.amount, payerName: null, label: `Cash out to ${i.bankLabel}`, status: displayStatus(i.state, false), createdAt: i.createdAt })),
  ];
  items.sort(after ? byPosition : (a, b) => byPosition(b, a));
  return items.slice(0, opts.limit);
}
