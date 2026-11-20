import { ok, type Outcome } from "@settle/contracts";
import { validateUsername } from "@settle/domain";
import type { Repos, UnitOfWork } from "@settle/ports";
import { payoutWallet } from "../payouts/applyTransition.js";
import { refuse } from "../payouts/refusal.js";

/** What the sender sees about the person they are sending to. Never an id or an address. */
export type Recipient = { username: string; displayName: string; verifiedBank: true };

/** A recipient as the send flow needs it internally: where the money goes. Never leaves the server. */
export type ResolvedRecipient = { userId: string; username: string; displayName: string; baseAddress: string };

const RECENT_LIMIT = 5;

/** "@Bob", " bob " and "BOB" all name `bob`. */
const usernameOf = (raw: string): string | null => {
  const u = validateUsername(raw.trim().replace(/^@/, ""));
  return u.ok ? u.username : null;
};

/**
 * The Settle user `rawUsername` names, if `userId` may send to them now: RECIPIENT_NOT_FOUND (malformed or
 * unknown), CANNOT_SEND_TO_SELF, RECIPIENT_NOT_READY (wallet not `ready`, or no Base address of their own).
 */
export async function resolveRecipient(r: Repos, userId: string, rawUsername: string): Promise<Outcome<ResolvedRecipient>> {
  const username = usernameOf(rawUsername);
  const payee = username ? await r.links.findPayee(username) : null;
  if (!payee) return refuse("RECIPIENT_NOT_FOUND", "There is no one on Settle with that username.");
  if (payee.userId === userId) return refuse("CANNOT_SEND_TO_SELF", "That's you. Pick someone else to send to.");
  const profile = await r.accounts.getProfile(payee.userId);
  const wallet = payee.walletStatus === "ready" ? await payoutWallet(r, payee.userId) : null;
  if (!profile || !wallet) return refuse("RECIPIENT_NOT_READY", "This person can't receive money yet. Nothing was sent.");
  return ok({ userId: payee.userId, username: profile.username, displayName: profile.displayName, baseAddress: wallet.baseAddress });
}

/** Looks up who a username is before sending: name and the verified-bank mark only. */
export async function findRecipient(deps: { uow: UnitOfWork }, userId: string, rawUsername: string): Promise<Outcome<Recipient>> {
  const found = await deps.uow.run((r) => resolveRecipient(r, userId, rawUsername));
  if (found.kind !== "ok") return found;
  // Everyone who signed up verified a bank account (P4 D9); the bank itself is never named.
  return ok({ username: found.value.username, displayName: found.value.displayName, verifiedBank: true });
}

/** Up to five people the user last sent to (failed sends excluded), most recent first. */
export async function recentRecipients(
  deps: { uow: UnitOfWork },
  userId: string,
): Promise<Array<{ username: string; displayName: string; lastSentAt: Date }>> {
  return deps.uow.run(async (r) => {
    const out: Array<{ username: string; displayName: string; lastSentAt: Date }> = [];
    for (const x of await r.transfers.recentRecipients(userId, RECENT_LIMIT)) {
      const p = await r.accounts.getProfile(x.userId);
      if (p) out.push({ username: p.username, displayName: p.displayName, lastSentAt: x.lastSentAt });
    }
    return out;
  });
}
