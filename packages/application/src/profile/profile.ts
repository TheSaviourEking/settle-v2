import { usd, type Usd } from "@settle/contracts";
import { userAvailable, validateUsername } from "@settle/domain";
import type { UnitOfWork, WalletStatus } from "@settle/ports";
import { isId } from "../links/links.js";

export type ProfileDeps = { uow: UnitOfWork };

export type Me = { username: string; displayName: string; tier: number; walletStatus: WalletStatus; balance: Usd };

/** The signed-in user's own view. The balance is the ledger's, read in the same transaction as the profile. */
export async function getMe(deps: ProfileDeps, userId: string): Promise<Me | null> {
  return deps.uow.run(async (r) => {
    const p = await r.accounts.getProfile(userId);
    if (!p) return null;
    return { ...p, balance: usd(await r.ledger.balance(userAvailable(userId))) };
  });
}

/** `YYYY-MM` in UTC. */
const month = (d: Date): string => d.toISOString().slice(0, 7);

export type PublicProfile = { username: string; displayName: string; memberSince: string };

/**
 * What anyone may see about a username: display name, username, member-since month. Contact,
 * bank and wallet detail are not even read. Null if the username is malformed or unknown.
 */
export async function getPublicProfile(deps: ProfileDeps, rawUsername: string): Promise<PublicProfile | null> {
  const u = validateUsername(rawUsername);
  if (!u.ok) return null;
  const p = await deps.uow.run((r) => r.accounts.getPublicProfile(u.username));
  return p ? { username: p.username, displayName: p.displayName, memberSince: month(p.createdAt) } : null;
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
