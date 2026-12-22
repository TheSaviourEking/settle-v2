import { formatUsd, usd } from "@settle/contracts";
import type { Clock, UnitOfWork } from "@settle/ports";
import { transferTotal } from "./read.js";

/** The worker topic for the sender's copy of a send, keyed by the transfer id. Payload `{ transferId }`. */
export const PAYMENT_SENT_TOPIC = "notify.payment_sent";

/** The recipient's receipt is written when their deposit is seen, which may be just after the send completes. */
export const SENT_RECEIPT_WAIT_MS = 10 * 60_000;
/** "It arrived instantly" is said only of a send that completed within this. */
const INSTANT_MS = 60_000;

export type PaymentSentNotice =
  | { send: true; to: string; template: "payment_sent"; data: Record<string, string> }
  /**
   * `no_receipt_yet`: ask again shortly. The others end it: not a send, not arrived, or a sender without an email
   * (this mail is email only).
   */
  | { send: false; reason: "no_transfer" | "moved_on" | "no_email" | "no_receipt_yet" };

const bare = (formatted: string): string => formatted.replace(/^\$/, "");

/** The sender's "You sent" email, read fresh at send time. The total includes the network fee they were charged. */
export async function paymentSentNotice(deps: { uow: UnitOfWork; clock: Clock }, transferId: string): Promise<PaymentSentNotice> {
  const now = deps.clock.now();
  return deps.uow.run(async (r): Promise<PaymentSentNotice> => {
    const t = await r.transfers.get(transferId);
    if (!t || t.kind !== "send" || t.recipientUserId === null) return { send: false, reason: "no_transfer" };
    if (t.state !== "completed") return { send: false, reason: "moved_on" };
    const email = (await r.accounts.contactsOf(t.userId)).find((c) => c.kind === "email");
    if (!email) return { send: false, reason: "no_email" };
    const receipt = await r.deposits.receiptOfTransfer(t.id);
    const arrivedAt = t.completedAt ?? t.updatedAt;
    if (receipt === null && now.getTime() - arrivedAt.getTime() < SENT_RECEIPT_WAIT_MS) return { send: false, reason: "no_receipt_yet" };
    const recipient = await r.accounts.getProfile(t.recipientUserId);
    const total = transferTotal(t);
    const fee = usd(total - t.amountUsd);
    return {
      send: true,
      to: email.value,
      template: "payment_sent",
      data: {
        recipient: recipient?.displayName.trim() ?? "",
        username: recipient?.username ?? "",
        amount: bare(formatUsd(t.amountUsd)),
        fee: formatUsd(fee) === "$0.00" ? "" : bare(formatUsd(fee)),
        total: bare(formatUsd(total)),
        note: t.note ?? "",
        serial: receipt ?? t.serial,
        receipt: receipt === null ? "" : "true",
        instant: arrivedAt.getTime() - t.createdAt.getTime() < INSTANT_MS ? "true" : "",
        sentAt: arrivedAt.toISOString(),
      },
    };
  });
}
