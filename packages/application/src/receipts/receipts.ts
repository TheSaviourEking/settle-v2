import { isSerial } from "@settle/domain";
import type { ActivityItem, PublicReceipt, UnitOfWork } from "@settle/ports";

export type ReceiptDeps = { uow: UnitOfWork };
export type { ActivityItem, PublicReceipt } from "@settle/ports";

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

/**
 * The user's credited deposits (one receipt each), at most ACTIVITY_LIMIT. Without `after`: the
 * newest, newest first. With `after`: those created strictly after it, oldest first, so a client
 * can page forward by passing the last item's `createdAt` without skipping anything.
 */
export async function listActivity(deps: ReceiptDeps, userId: string, after?: Date): Promise<ActivityItem[]> {
  const rows = await deps.uow.run((r) => r.deposits.listReceipts(userId, { ...(after ? { after } : {}), limit: ACTIVITY_LIMIT }));
  return rows.map((i) => ({ serial: i.serial, amount: i.amount, payerName: i.payerName, createdAt: i.createdAt }));
}
