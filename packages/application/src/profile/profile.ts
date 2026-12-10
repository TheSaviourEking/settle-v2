import { usd, type Usd } from "@settle/contracts";
import { moneyOutStatus, userAvailable, validateUsername } from "@settle/domain";
import type { Clock, Privacy, UnitOfWork, WalletStatus } from "@settle/ports";
import { isId } from "../links/links.js";

export type ProfileDeps = { uow: UnitOfWork };

export type Me = {
  username: string;
  displayName: string;
  tier: number;
  walletStatus: WalletStatus;
  balance: Usd;
  /** Tier 2 or above with withdrawals switched on (P4 D10): whether Settings may offer a wallet. */
  canWithdraw: boolean;
  /** Whether money can leave, as the money-out gates decide it (`moneyOutStatus`): a freeze wins over a lock. */
  frozen: boolean;
  locked: boolean;
  /** The lock's end; null when not locked, or when `locked` and the end is not a valid time. */
  moneyOutLockedUntil: Date | null;
  /** The kill switches in force (`sendsPaused`, `payoutsPaused`), for the paused banner. */
  paused: { sends: boolean; payouts: boolean };
};

/**
 * The signed-in user's own view. The balance is the ledger's, read in the same transaction as the profile; the
 * money-out state and the switches are read there too, so the screen never disagrees with the gates.
 */
export async function getMe(deps: ProfileDeps & { clock: Clock }, userId: string): Promise<Me | null> {
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    const p = await r.accounts.getProfile(userId);
    const gate = await r.accounts.getCashoutProfile(userId);
    if (!p || !gate) return null;
    const flags = (await r.config.effective("feature_flags", now)).value;
    const out = moneyOutStatus(gate, now);
    return {
      ...p,
      balance: usd(await r.ledger.balance(userAvailable(userId))),
      canWithdraw: p.tier >= 2 && flags.withdrawalsEnabled,
      frozen: out.frozen,
      locked: out.locked,
      moneyOutLockedUntil: out.lockedUntil,
      paused: { sends: flags.sendsPaused, payouts: flags.payoutsPaused },
    };
  });
}

/** `YYYY-MM` in Lagos time (UTC+1, no daylight saving): the month the person joined as they would say it. */
const month = (d: Date): string => new Date(d.getTime() + 3_600_000).toISOString().slice(0, 7);

export type PublicProfile = {
  username: string;
  displayName: string;
  /** A verified bank account exists. The bank itself is never read or shown. */
  verifiedBank: boolean;
  /** Tier 2 or above: an ID was checked against the person's name (D18). A boolean only, never the tier number. */
  identityVerified: boolean;
  /** `YYYY-MM`, or null when the person hides it. */
  memberSince: string | null;
  /** Receipts on credited deposits (not dust), or null when the person hides it. */
  paymentsReceived: number | null;
};

/**
 * What anyone may see about a username: the name, the verified-bank and identity-verified flags, and the two
 * signals the person chooses to show. Contact, bank and wallet detail are not even read. Null if the username is malformed or unknown.
 */
export async function getPublicProfile(deps: ProfileDeps, rawUsername: string): Promise<PublicProfile | null> {
  const u = validateUsername(rawUsername);
  if (!u.ok) return null;
  const p = await deps.uow.run((r) => r.accounts.getPublicProfile(u.username));
  if (!p) return null;
  return {
    username: p.username,
    displayName: p.displayName,
    verifiedBank: p.verifiedBank,
    identityVerified: p.tier >= 2,
    memberSince: p.showMemberSince ? month(p.createdAt) : null,
    paymentsReceived: p.showPaymentsReceived ? p.paymentsReceived : null,
  };
}

export type { Privacy } from "@settle/ports";

export async function getPrivacy(deps: ProfileDeps, userId: string): Promise<Privacy | null> {
  return deps.uow.run((r) => r.accounts.getPrivacy(userId));
}

/** Changes only the switches given. Null if the user does not exist. */
export async function setPrivacy(deps: ProfileDeps, userId: string, change: Partial<Privacy>): Promise<Privacy | null> {
  return deps.uow.run((r) => r.accounts.setPrivacy(userId, change));
}

/** False for a malformed, reserved or taken username. */
export async function usernameAvailable(deps: ProfileDeps, rawUsername: string): Promise<boolean> {
  const u = validateUsername(rawUsername);
  if (!u.ok) return false;
  return (await deps.uow.run((r) => r.accounts.getPublicProfile(u.username))) === null;
}

const SLUG = /^[a-z0-9]{8}$/;

/** What a payer sees of a link: no owner id, no internal id. Null if the user or slug is unknown (or the slug is another user's). */
export async function getPublicLink(deps: ProfileDeps, rawUsername: string, slug: string) {
  const u = validateUsername(rawUsername);
  if (!u.ok || !SLUG.test(slug)) return null;
  return deps.uow.run((r) => r.links.findPublicLink(u.username, slug));
}

/** For the payer's page to poll: waiting until the deposit is credited, then the receipt serial. */
export async function getIntentStatus(
  deps: ProfileDeps,
  intentId: string,
): Promise<{ status: "waiting" | "received"; receiptSerial?: string } | null> {
  if (!isId(intentId)) return null;
  return deps.uow.run((r) => r.links.intentStatus(intentId));
}
