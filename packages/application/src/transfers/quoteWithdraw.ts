import { ok, usd, type Outcome, type Usd } from "@settle/contracts";
import { moneyOutRefusal } from "../compliance/limits.js";
import { resolveConfig } from "../config/resolve.js";
import { refuse } from "../payouts/refusal.js";
import { priceAndStore, senderState, type SendDeps } from "./quote.js";
import { shortAddress } from "./read.js";
import { usableAddress, withdrawalsAllowed } from "./withdrawAddresses.js";

export type WithdrawQuote = {
  quoteId: string;
  amount: Usd;
  /** The buffered network cost the sender pays on top (P4 D2). */
  networkCost: Usd;
  total: Usd;
  /** The saved address, as the confirm screen shows it: the label and a shortened address. */
  address: { id: string; label: string | null; address: string };
  expiresAt: Date;
};

/**
 * Quotes a withdrawal of `amount` to one of the user's saved addresses. The same as `quoteSend` (kill switch,
 * amount, limits shared with cash-outs, buffered network cost) plus: withdrawals switched on, Tier 2, and the
 * address the user's own, active and past its cooling-off (ADDRESS_COOLING_OFF carries `usableFrom`). The
 * address is screened again at confirm, not here. Nothing is reserved.
 */
export async function quoteWithdraw(deps: SendDeps, userId: string, i: { addressId: string; amount: Usd; note?: string }): Promise<Outcome<WithdrawQuote>> {
  const now = deps.clock.now();
  const config = await resolveConfig(deps.uow, deps.clock);
  if (config.flags.value.sendsPaused) return refuse("SENDS_PAUSED", "Sending is paused right now. Your balance is unchanged.");

  const state = await deps.uow.run(async (r) => {
    const sender = await senderState(r, userId, now);
    if (sender.kind !== "ok") return sender;
    // A frozen or locked account hears that first, whatever its tier (D9).
    const blocked = moneyOutRefusal(sender.value.profile, now, "Sending is");
    if (blocked) return blocked;
    const allowed = withdrawalsAllowed(config.flags.value, sender.value.profile, config.limits.value);
    if (allowed) return allowed;
    const address = await usableAddress(r, userId, i.addressId, now);
    if (address.kind !== "ok") return address;
    return ok({ sender: sender.value, address: address.value });
  });
  if (state.kind !== "ok") return state;
  const { address } = state.value;

  const priced = await priceAndStore(
    deps,
    userId,
    now,
    config,
    state.value.sender,
    { kind: "withdraw", recipientUserId: null, withdrawAddressId: address.id, toAddress: address.address, linkId: null },
    { amount: i.amount, note: i.note },
  );
  if (priced.kind !== "ok") return priced;
  return ok({
    quoteId: priced.value.quoteId,
    amount: i.amount,
    networkCost: priced.value.buffer,
    total: usd(i.amount + priced.value.buffer),
    address: { id: address.id, label: address.label, address: shortAddress(address.address) },
    expiresAt: priced.value.expiresAt,
  });
}
