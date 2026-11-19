import { ok, TERMINAL_PAYOUT_STATES, type Ngn, type Outcome, type PayoutState, type Usd } from "@settle/contracts";
import { isSerial } from "@settle/domain";
import type { Clock, UnitOfWork } from "@settle/ports";
import { isId } from "../links/links.js";
import { refuse } from "./refusal.js";

/** What the person is told about a cash-out. Internal states never leave the server. */
export type PayoutStatus = "on_its_way" | "delayed" | "arrived" | "coming_back" | "back_in_balance" | "checking";

export type PayoutView = {
  id: string;
  serial: string;
  state: PayoutStatus;
  amountUsd: Usd;
  feeUsd: Usd;
  effectiveRate: string;
  ngnNet: Ngn;
  /** What the provider reports it paid; null until it reports. */
  ngnOut: Ngn | null;
  /** "GTBank ···6789": never the account number. */
  bank: string;
  createdAt: Date;
  completedAt: Date | null;
  /** Seconds from confirming to arriving, or to now while it is still open. */
  seconds: number;
};

/** `slow`: the payout has been open longer than `slowNoticeSeconds`. Only a payout still on its way can be delayed. */
export function displayStatus(state: PayoutState, slow: boolean): PayoutStatus {
  switch (state) {
    case "completed":
      return "arrived";
    case "returning":
      return "coming_back";
    case "failed":
    case "returned":
      return "back_in_balance";
    case "needs_review":
      return "checking";
    default:
      return slow ? "delayed" : "on_its_way";
  }
}

/**
 * One of the user's own payouts, by id or serial (any case). Exactly the person's view, picked field by
 * field: no deposit address, provider status, transfer reference, ledger or failure detail.
 */
export async function getPayout(deps: { uow: UnitOfWork; clock: Clock }, userId: string, idOrSerial: string): Promise<Outcome<PayoutView>> {
  const key = idOrSerial.trim();
  const serial = key.toUpperCase();
  if (!isId(key) && !isSerial(serial)) return refuse("NOT_FOUND", "Not found");
  const found = await deps.uow.run(async (r) => {
    const p = isId(key) ? await r.payouts.getForUser(userId, key) : await r.payouts.getBySerial(userId, serial);
    if (!p) return null;
    const risk = await r.config.atVersion("risk_settings", p.riskVersion);
    return { p, slowNoticeSeconds: risk.value.slowNoticeSeconds };
  });
  if (!found) return refuse("NOT_FOUND", "Not found");
  const { p, slowNoticeSeconds } = found;
  const end = p.completedAt ?? deps.clock.now();
  const seconds = Math.max(0, Math.floor((end.getTime() - p.createdAt.getTime()) / 1000));
  const open = !TERMINAL_PAYOUT_STATES.includes(p.state);
  return ok({
    id: p.id,
    serial: p.serial,
    state: displayStatus(p.state, open && seconds > slowNoticeSeconds),
    amountUsd: p.amountUsd,
    feeUsd: p.feeUsd,
    effectiveRate: p.effectiveRate,
    ngnNet: p.ngnNetKobo,
    ngnOut: p.ngnOutKobo,
    bank: p.bankLabel,
    createdAt: p.createdAt,
    completedAt: p.completedAt,
    seconds,
  });
}
