import { ok, usd, type Outcome, type TransferState, type Usd } from "@settle/contracts";
import { isSerial } from "@settle/domain";
import type { TransferKind, TransferRecord, UnitOfWork } from "@settle/ports";
import { isId } from "../links/links.js";
import { refuse } from "../payouts/refusal.js";

/** What the person is told about a transfer (P4 D15). Internal states never leave the server. */
export type TransferStatus = "on_its_way" | "arrived" | "checking" | "back_in_balance";

export type TransferView = {
  id: string;
  serial: string;
  kind: TransferKind;
  status: TransferStatus;
  amount: Usd;
  /** The buffered network cost shown and set aside at the quote. */
  networkCost: Usd;
  /** What the sender was actually charged for the network: `min(actual, buffer)` once completed, 0 if it failed, null until known. */
  charged: Usd | null;
  /** `amount + charged`, or `amount + networkCost` while the charge is not yet known; 0 for a failed transfer (nothing was paid). */
  total: Usd;
  /** A send names the person; a withdrawal shows a shortened address, never the full one. */
  recipient: { username: string; displayName: string } | { address: string; label: string | null };
  note: string | null;
  createdAt: Date;
  completedAt: Date | null;
};

export function transferStatus(state: TransferState): TransferStatus {
  switch (state) {
    case "completed":
      return "arrived";
    case "failed":
      return "back_in_balance";
    case "send_unknown":
    case "send_unseen":
    case "needs_review":
      return "checking";
    case "reserved":
    case "sending":
    case "sent":
      return "on_its_way";
  }
}

/** `0x12…ab34`: enough to recognise, never enough to copy. */
export const shortAddress = (address: string): string => `${address.slice(0, 4)}…${address.slice(-4)}`;

/** The fields `chargedOf` and `transferTotal` read: a `TransferRecord`, or a row of the activity feed. */
type Charge = Pick<TransferRecord, "state" | "amountUsd" | "bufferUsd" | "actualFeeUsd">;

function chargedOf(x: Charge): Usd | null {
  if (x.state === "failed") return usd(0n);
  if (x.state !== "completed" || x.actualFeeUsd === null) return null;
  return x.actualFeeUsd < x.bufferUsd ? x.actualFeeUsd : x.bufferUsd;
}

/**
 * What the sender paid: `amount + charged`, or `amount + buffer` while the charge is not yet known. A failed
 * transfer cost nothing (the whole reserve came back), so its total is 0; `amount` stays the attempted amount.
 */
export function transferTotal(x: Charge): Usd {
  if (x.state === "failed") return usd(0n);
  return usd(x.amountUsd + (chargedOf(x) ?? x.bufferUsd));
}

/**
 * One of the user's own transfers, by id or serial (any case). Exactly the person's view, picked field by
 * field: no full address, tx hash, provider reference, block or failure detail.
 */
export async function getTransfer(deps: { uow: UnitOfWork }, userId: string, idOrSerial: string, kind?: TransferKind): Promise<Outcome<TransferView>> {
  const key = idOrSerial.trim();
  const serial = key.toUpperCase();
  if (!isId(key) && !isSerial(serial)) return refuse("NOT_FOUND", "Not found");
  const found = await deps.uow.run(async (r) => {
    const x = await r.transfers.getForUser(userId, isId(key) ? key : serial);
    // Asked for one kind (a route's own), a transfer of the other kind is not found.
    if (!x || (kind !== undefined && x.kind !== kind)) return null;
    const person = x.kind === "send" && x.recipientUserId ? await r.accounts.getProfile(x.recipientUserId) : null;
    // The owner's own saved address, for its label (read in any state: a removed address keeps its history).
    const saved = x.kind === "withdraw" && x.withdrawAddressId ? await r.withdrawAddresses.get(userId, x.withdrawAddressId) : null;
    return { x, person, saved };
  });
  if (!found) return refuse("NOT_FOUND", "Not found");
  const { x, person, saved } = found;
  const charged = chargedOf(x);
  return ok({
    id: x.id,
    serial: x.serial,
    kind: x.kind,
    status: transferStatus(x.state),
    amount: x.amountUsd,
    networkCost: x.bufferUsd,
    charged,
    total: transferTotal(x),
    recipient:
      x.kind === "send"
        ? { username: person?.username ?? "", displayName: person?.displayName ?? "" }
        : { address: shortAddress(x.toAddress), label: saved?.label ?? null },
    note: x.note,
    createdAt: x.createdAt,
    completedAt: x.completedAt,
  });
}
