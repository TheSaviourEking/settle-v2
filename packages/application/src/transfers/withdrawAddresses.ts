import { lagosTime, newId, ok, usd, type FeatureFlags, type LimitTiers, type Outcome } from "@settle/contracts";
import { parseEvmAddress } from "@settle/domain";
import type { CashoutProfile, Clock, Repos, ScreeningProvider, UnitOfWork, WithdrawAddressRecord } from "@settle/ports";
import { LIMIT_REFUSAL_TAIL, verifyHint } from "../compliance/limits.js";
import { consumeStepUp, verifyStepUpCode } from "../identity/stepUp.js";
import { isId } from "../links/links.js";
import { cleanText } from "../links/text.js";
import { refuse } from "../payouts/refusal.js";
import { SANCTIONS_LIST_EMPTY, SANCTIONS_LIST_STALE } from "../screening/sanctionsList.js";
import { shortAddress } from "./read.js";

export type WithdrawAddressDeps = { uow: UnitOfWork; clock: Clock; screening: ScreeningProvider; pepper: string };

/** The worker topic for security notices (email and SMS). One message per channel, so a retry never repeats the other. */
export const NOTIFY_SECURITY = "notify.security";

/**
 * What goes in the outbox for `notify.security`: ids and the channel only, never a contact, a name or a token.
 *  - `withdraw_address_added` goes to the account's current contacts.
 *  - The recovery notices name a contact change: `contact_changed` and `account_frozen` go to the contacts it
 *    replaced, `recovery_complete` to its new contact (read from the change, never the account's contacts now).
 */
export type SecurityPayload =
  | { template: "withdraw_address_added"; userId: string; addressId: string; channel: "email" | "sms" }
  | { template: "contact_changed" | "recovery_complete" | "account_frozen"; changeId: string; channel: "email" | "sms" };

/** A checked address waits this long for its code: the same as the step-up code's own lifetime. */
export const PENDING_ADDRESS_TTL_MS = 10 * 60_000;
export const LABEL_MAX = 40;

/** What the owner sees in Settings. The full address is shown to its owner only, never in any other view. */
export type WithdrawAddressView = { id: string; label: string | null; address: string; usableFrom: Date; coolingOff: boolean };

const NOT_FOUND = "That address was not found. Check it again to get a new code.";

export const withdrawalsOff = <T = never>(): Outcome<T> => refuse("WITHDRAWALS_OFF", "Sending to a crypto wallet is not available yet. Your balance is unchanged.");

/**
 * Withdrawals switched on, and the person on Tier 2 or above (P4 D10). TIER_REQUIRED carries the D20 verify hint
 * (`verifyHint` with no amount: the tier that opens the feature), when a tier above is open.
 */
export function withdrawalsAllowed(flags: FeatureFlags, profile: Pick<CashoutProfile, "tier">, limits: LimitTiers): Outcome<never> | null {
  if (!flags.withdrawalsEnabled) return withdrawalsOff();
  if (profile.tier < 2) {
    // Below Tier 2: the hint asks for the Tier 2 IDs from the flag, so there is nothing to read here.
    const hint = verifyHint({ tier: profile.tier, limits, flags, amount: usd(0n), usedToday: usd(0n), missingIds: [] });
    return refuse("TIER_REQUIRED", `Sending to a crypto wallet needs Tier 2. ${LIMIT_REFUSAL_TAIL}`, Object.keys(hint).length > 0 ? hint : undefined);
  }
  return null;
}

/**
 * Saving an address: `withdrawalsAllowed`, except that a frozen account hears it is frozen before any tier hint
 * (D9, deferred item 141): telling a frozen Tier 2 person to verify would send them the wrong way. Withdrawals
 * switched off still answer WITHDRAWALS_OFF first, so a frozen account sees no crypto word either.
 */
export async function addressSaveAllowedAt(r: Repos, profile: Pick<CashoutProfile, "tier" | "frozenAt">, now: Date): Promise<Outcome<never> | null> {
  const flags = (await r.config.effective("feature_flags", now)).value;
  if (!flags.withdrawalsEnabled) return withdrawalsOff();
  if (profile.frozenAt !== null) {
    return refuse("ACCOUNT_FROZEN", "Your account is frozen while we look into it, so you can't add an address. Nothing was saved. Your balance is safe.");
  }
  return withdrawalsAllowed(flags, profile, (await r.config.effective("limit_tiers", now)).value);
}

/** `withdrawalsAllowed` with the flags and limits in force at `now`. */
export async function withdrawalsAllowedAt(r: Repos, profile: Pick<CashoutProfile, "tier">, now: Date): Promise<Outcome<never> | null> {
  return withdrawalsAllowed((await r.config.effective("feature_flags", now)).value, profile, (await r.config.effective("limit_tiers", now)).value);
}

/**
 * The screening verdict as a refusal, or null when `clear`. Anything else fails closed: `blocked` is
 * ADDRESS_BLOCKED; `unknown` (and a provider `rejected`) is SCREENING_UNAVAILABLE. A sanctions list that is empty or
 * stale can stay that way for days, so its refusal promises no retry (R6).
 */
export async function screenRefusal(screening: ScreeningProvider, address: string, after: string): Promise<Outcome<never> | null> {
  const s = await screening.screenAddress({ chain: "base", address });
  if (s.kind === "ok" && s.value.result === "clear") return null;
  if (s.kind === "ok") return refuse("ADDRESS_BLOCKED", `We can't send money to this address. ${after}`);
  if (s.kind === "unknown" && (s.evidence === SANCTIONS_LIST_EMPTY || s.evidence === SANCTIONS_LIST_STALE)) {
    return refuse("SCREENING_UNAVAILABLE", `We can't check this right now. ${after}`);
  }
  return refuse("SCREENING_UNAVAILABLE", `We couldn't check this address right now. ${after} Try again shortly.`);
}

const settleUser = (): Outcome<never> =>
  refuse("ADDRESS_IS_SETTLE_USER", "This address belongs to someone on Settle. Send to their username instead.");

/**
 * The saved address a withdrawal goes to, if it may be used now: the user's own (else NOT_FOUND), active (a
 * removed or never-confirmed one is ADDRESS_INVALID), past its cooling-off (ADDRESS_COOLING_OFF, with
 * `usableFrom`) and not a Settle wallet. `lock` holds the row for the rest of the transaction (confirm).
 */
export async function usableAddress(r: Repos, userId: string, addressId: string, now: Date, lock = false): Promise<Outcome<WithdrawAddressRecord>> {
  const a = isId(addressId) ? await (lock ? r.withdrawAddresses.getForUse(userId, addressId) : r.withdrawAddresses.get(userId, addressId)) : null;
  if (!a) return refuse("NOT_FOUND", "That address was not found.");
  if (a.state !== "active" || !a.usableFrom) return refuse("ADDRESS_INVALID", "That address is no longer saved. Add it again in Settings to use it. Your balance is unchanged.");
  if (a.usableFrom.getTime() > now.getTime()) {
    const at = a.usableFrom.toISOString();
    return refuse("ADDRESS_COOLING_OFF", `A new address can receive money from ${lagosTime(at)}, Lagos time. Your balance is unchanged.`, { usableFrom: at });
  }
  if (await r.withdrawAddresses.isSettleAddress(a.address)) return settleUser();
  return ok(a);
}

const viewOf = (a: WithdrawAddressRecord, now: Date): WithdrawAddressView => {
  const usableFrom = a.usableFrom ?? a.createdAt;
  return { id: a.id, label: a.label, address: a.address, usableFrom, coolingOff: usableFrom.getTime() > now.getTime() };
};

/**
 * Step 1 of adding an address: checks it and stores it `pending` for ten minutes, ready for a step-up code
 * bound to its id. Refuses, storing nothing: withdrawals off, the account frozen, or below Tier 2; a malformed address or a bad
 * EIP-55 checksum (ADDRESS_INVALID); a Settle wallet (ADDRESS_IS_SETTLE_USER); an address already saved
 * (CONFLICT); and anything screening does not call `clear`. Checking a pending address again replaces it.
 */
export async function checkWithdrawAddress(
  deps: Omit<WithdrawAddressDeps, "pepper">,
  userId: string,
  i: { address: string; label?: string },
): Promise<Outcome<{ pendingId: string; expiresAt: Date }>> {
  const now = deps.clock.now();
  const gate = await deps.uow.run(async (r) => {
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return refuse("NOT_FOUND", "Not found");
    return addressSaveAllowedAt(r, profile, now);
  });
  if (gate) return gate;

  const label = i.label === undefined ? null : cleanText(i.label, LABEL_MAX);
  if (label === null && i.label !== undefined) return refuse("VALIDATION", `A name must be at most ${LABEL_MAX} characters, with no control or invisible characters.`);
  const parsed = parseEvmAddress(i.address);
  if (!parsed.ok) return refuse("ADDRESS_INVALID", "That isn't a valid address. Check it and try again.");
  const address = parsed.address;

  const before = await deps.uow.run(async (r) => {
    if (await r.withdrawAddresses.isSettleAddress(address)) return settleUser();
    const live = await r.withdrawAddresses.findLive(userId, "base", address);
    return live?.state === "active" ? refuse("CONFLICT", "That address is already saved.") : null;
  });
  if (before) return before;

  // Screened outside any transaction: a slow provider never holds a database connection.
  const screen = await screenRefusal(deps.screening, address, "Nothing was saved.");
  if (screen) return screen;

  const pendingId = newId();
  const stored = await deps.uow.run(async (r) => {
    const live = await r.withdrawAddresses.findLive(userId, "base", address);
    if (live?.state === "active") return false;
    // An earlier check of the same address that was never confirmed is superseded by this one.
    if (live) await r.withdrawAddresses.remove(userId, live.id, now);
    return r.withdrawAddresses.insertPending({ id: pendingId, userId, chain: "base", address, label: label || null, screenedAt: now, createdAt: now });
  });
  if (!stored) return refuse("CONFLICT", "That address is already saved.");
  return ok({ pendingId, expiresAt: new Date(now.getTime() + PENDING_ADDRESS_TTL_MS) });
}

/** The pending row `pendingId` of `userId` (looked up as theirs: another user's id is not found), if it may still be added. */
async function pendingGate(r: Repos, userId: string, pendingId: string, now: Date): Promise<Outcome<never> | null> {
  const profile = await r.accounts.getCashoutProfile(userId);
  if (!profile) return refuse("NOT_FOUND", NOT_FOUND);
  const allowed = await addressSaveAllowedAt(r, profile, now);
  if (allowed) return allowed;
  const row = await r.withdrawAddresses.get(userId, pendingId);
  if (!row || row.state !== "pending") return refuse("NOT_FOUND", NOT_FOUND);
  if (row.createdAt.getTime() + PENDING_ADDRESS_TTL_MS <= now.getTime()) {
    return refuse("CODE_EXPIRED", "That took too long. Check the address again to get a new code.");
  }
  return null;
}

/** A refusal raised inside the transaction, so everything it wrote rolls back. */
class Refused extends Error {
  constructor(readonly outcome: Outcome<never>) {
    super("refused");
  }
}

/**
 * Step 2: the step-up code (purpose `add_withdraw_address`, bound to this pending id) makes the address
 * active, usable from now + `withdrawCoolingOffSeconds`, and queues the security notice to every contact.
 * The row is loaded as the caller's and must still be pending and unexpired before the code is tried; the
 * code is consumed in the same transaction as the activation.
 */
export async function addWithdrawAddress(deps: Omit<WithdrawAddressDeps, "screening">, userId: string, i: { pendingId: string; code: string }): Promise<Outcome<WithdrawAddressView>> {
  if (!isId(i.pendingId)) return refuse("NOT_FOUND", NOT_FOUND);
  const pre = await deps.uow.run((r) => pendingGate(r, userId, i.pendingId, deps.clock.now()));
  if (pre) return pre;

  const key = { userId, purpose: "add_withdraw_address" as const, subjectId: i.pendingId };
  const proof = await verifyStepUpCode(deps, { ...key, code: i.code });
  if (proof.kind !== "ok") return proof;

  try {
    return await deps.uow.run(async (r): Promise<Outcome<WithdrawAddressView>> => {
      const at = deps.clock.now();
      const gate = await pendingGate(r, userId, i.pendingId, at);
      if (gate) throw new Refused(gate);
      const consumed = await consumeStepUp(r, proof.value, key, at);
      if (consumed.kind !== "ok") throw new Refused(consumed);
      const risk = (await r.config.effective("risk_settings", at)).value;
      const usableFrom = new Date(at.getTime() + risk.withdrawCoolingOffSeconds * 1000);
      if (!(await r.withdrawAddresses.activate(userId, i.pendingId, at, usableFrom))) throw new Refused(refuse("NOT_FOUND", NOT_FOUND));
      for (const c of await r.accounts.contactsOf(userId)) {
        const channel = c.kind === "email" ? "email" : "sms";
        const payload: SecurityPayload = { template: "withdraw_address_added", userId, addressId: i.pendingId, channel };
        await r.outbox.enqueue({ topic: NOTIFY_SECURITY, key: `withdraw_address_added:${i.pendingId}:${channel}`, payload, availableAt: at });
      }
      const row = await r.withdrawAddresses.get(userId, i.pendingId);
      if (!row) throw new Error(`withdraw address ${i.pendingId} vanished after activation`);
      return ok(viewOf(row, at));
    });
  } catch (e) {
    if (e instanceof Refused) return e.outcome;
    throw e;
  }
}

/** The user's saved (active) addresses, oldest first, each with when it becomes usable. Owner only. */
export async function listWithdrawAddresses(deps: { uow: UnitOfWork; clock: Clock }, userId: string): Promise<WithdrawAddressView[]> {
  const now = deps.clock.now();
  return (await deps.uow.run((r) => r.withdrawAddresses.listActive(userId))).map((a) => viewOf(a, now));
}

/**
 * `GET /v1/withdraw-addresses`: the owner's saved addresses, behind the same gate as adding one or sending to one
 * (`withdrawalsAllowed`). Below Tier 2, TIER_REQUIRED carries the verify hint Settings shows under "Sending to a
 * crypto wallet?" (Task 11 B7); with withdrawals off, WITHDRAWALS_OFF, and Settings shows no crypto word.
 */
export async function withdrawAddressesFor(deps: { uow: UnitOfWork; clock: Clock }, userId: string): Promise<Outcome<WithdrawAddressView[]>> {
  const now = deps.clock.now();
  const gate = await deps.uow.run(async (r) => {
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return refuse("NOT_FOUND", "Not found");
    return withdrawalsAllowedAt(r, profile, now);
  });
  if (gate) return gate;
  return ok(await listWithdrawAddresses(deps, userId));
}

/** Removes one of the user's own addresses (pending or active). Another user's id is NOT_FOUND. */
export async function removeWithdrawAddress(deps: { uow: UnitOfWork; clock: Clock }, userId: string, id: string): Promise<Outcome<{ removed: true }>> {
  if (!isId(id)) return refuse("NOT_FOUND", "That address was not found.");
  const done = await deps.uow.run((r) => r.withdrawAddresses.remove(userId, id, deps.clock.now()));
  return done ? ok({ removed: true }) : refuse("NOT_FOUND", "That address was not found.");
}

/**
 * The data for the `withdraw_address_added` security message: the label and a shortened address (never the
 * whole one) and when it becomes usable. Null if the address is unknown or not the user's.
 */
export async function withdrawAddressNotice(
  deps: { uow: UnitOfWork },
  userId: string,
  addressId: string,
): Promise<{ label: string; address: string; usableFrom: string } | null> {
  if (!isId(addressId)) return null;
  const a = await deps.uow.run((r) => r.withdrawAddresses.get(userId, addressId));
  if (!a || !a.usableFrom) return null;
  return { label: a.label ?? "", address: shortAddress(a.address), usableFrom: a.usableFrom.toISOString() };
}
