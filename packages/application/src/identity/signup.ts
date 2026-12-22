import { newId, ok, rejected, type Outcome } from "@settle/contracts";
import { userAvailable, validateUsername } from "@settle/domain";
import type { BankDirectory } from "@settle/ports";
import type { IdentityDeps } from "./codes.js";
import { sha256Hex } from "./crypto.js";
import { issueSession } from "./issue.js";
import { NOTIFY_ACCOUNT, type AccountPayload } from "./welcome.js";

export type SignUpDeps = Pick<IdentityDeps, "uow" | "clock" | "random"> & { banks: BankDirectory };

/** Thrown inside the transaction to roll everything back (including the ticket) with a typed outcome. */
class Abort extends Error {
  constructor(readonly outcome: { code: string; message: string }) {
    super(outcome.code);
  }
}

/** "ADA OKONKWO" -> "Ada Okonkwo"; also capitalises after hyphens and apostrophes. */
export function titleCase(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/(^|[\s'’-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

export async function signUp(
  deps: SignUpDeps,
  i: { ticket: string; username: string; bankCode: string; accountNumber: string; ip: string; userAgent: string; device?: string | undefined },
): Promise<Outcome<{ token: string; userId: string }>> {
  const u = validateUsername(i.username);
  if (!u.ok) return rejected(u.code, "Username must be 3-20 letters, digits or underscores, starting with a letter");

  // Cheap shape checks and a read-only ticket check come first: bank lookups cost money and
  // this endpoint is unauthenticated.
  if (!/^\d{3,6}$/.test(i.bankCode)) return rejected("VALIDATION", "Invalid bank code");
  if (!/^\d{10}$/.test(i.accountNumber)) return rejected("VALIDATION", "Account number must be 10 digits");
  const ticketHash = sha256Hex(i.ticket);
  if (!(await deps.uow.run((r) => r.accounts.ticketIsLive(ticketHash, deps.clock.now())))) {
    return rejected("CODE_INVALID", "Invalid or expired sign-up link");
  }

  // The name always comes from the bank; the client supplies no name.
  const resolved = await deps.banks.resolveAccount({ bankCode: i.bankCode, accountNumber: i.accountNumber });
  if (resolved.kind === "rejected") return rejected("BANK_ACCOUNT_UNRESOLVED", "Bank account could not be verified");
  if (resolved.kind === "unknown") return rejected("PROVIDER_UNAVAILABLE", "Bank verification is unavailable. Try again.");

  const now = deps.clock.now();
  const userId = newId();
  const accountName = resolved.value.accountName;
  try {
    const token = await deps.uow.run(async (r) => {
      const contact = await r.accounts.consumeSignupTicket(ticketHash, now);
      if (!contact) throw new Abort({ code: "CODE_INVALID", message: "Invalid or expired sign-up link" });
      const exists = new Abort({ code: "CONFLICT", message: "This contact already has an account" });
      // An existing account for the contact outranks a username clash.
      if (await r.identity.findUserIdByContact(contact)) throw exists;
      if (!(await r.accounts.insertUser({ id: userId, username: u.username, displayName: titleCase(accountName), now }))) {
        if (await r.identity.findUserIdByContact(contact)) throw exists;
        throw new Abort({ code: "USERNAME_TAKEN", message: "Username is taken" });
      }
      if (!(await r.accounts.insertContact({ userId, contact }))) throw exists;
      await r.accounts.insertBankAccount({
        userId,
        bankCode: i.bankCode,
        accountNumber: i.accountNumber,
        accountName,
        verified: true,
        now,
      });
      await r.ledger.ensureAccount(userAvailable(userId), "user_available");
      await r.outbox.enqueue({ topic: "wallet.provision", key: `user:${userId}`, payload: { userId } });
      const welcome: AccountPayload = { template: "welcome", userId };
      await r.outbox.enqueue({ topic: NOTIFY_ACCOUNT, key: `welcome:${userId}`, payload: welcome });
      // A new account's first browser: remembered, and nothing is sent.
      return issueSession(r, deps.random, { userId, userAgent: i.userAgent, device: i.device, now });
    });
    return ok({ token, userId });
  } catch (e) {
    if (e instanceof Abort) return rejected(e.outcome.code, e.outcome.message);
    throw e;
  }
}
