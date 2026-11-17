import { newId, ok, rejected, type Outcome } from "@settle/contracts";
import { userAvailable, validateUsername } from "@settle/domain";
import type { BankDirectory } from "@settle/ports";
import type { IdentityDeps } from "./codes.js";
import { sha256Hex } from "./crypto.js";
import { issueSession } from "./issue.js";

export type SignUpDeps = Pick<IdentityDeps, "uow" | "clock" | "random"> & { banks: BankDirectory };

/** Thrown inside the transaction to roll everything back (including the ticket) with a typed outcome. */
class Abort extends Error {
  constructor(readonly outcome: { code: string; message: string }) {
    super(outcome.code);
  }
}

/** "ADA OKONKWO" -> "Ada Okonkwo"; also capitalises after hyphens and apostrophes. */
function titleCase(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/(^|[\s'’-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

export async function signUp(
  deps: SignUpDeps,
  i: { ticket: string; username: string; bankCode: string; accountNumber: string; ip: string; userAgent: string },
): Promise<Outcome<{ token: string; userId: string }>> {
  const u = validateUsername(i.username);
  if (!u.ok) return rejected(u.code, "Username must be 3-20 letters, digits or underscores, starting with a letter");

  // The name always comes from the bank; the client supplies no name.
  const resolved = await deps.banks.resolveAccount({ bankCode: i.bankCode, accountNumber: i.accountNumber });
  if (resolved.kind === "rejected") return rejected("BANK_ACCOUNT_UNRESOLVED", "Bank account could not be verified");
  if (resolved.kind === "unknown") return rejected("PROVIDER_UNAVAILABLE", "Bank verification is unavailable. Try again.");

  const now = deps.clock.now();
  const userId = newId();
  const accountName = resolved.value.accountName;
  try {
    const token = await deps.uow.run(async (r) => {
      const contact = await r.accounts.consumeSignupTicket(sha256Hex(i.ticket), now);
      if (!contact) throw new Abort({ code: "CODE_INVALID", message: "Invalid or expired sign-up link" });
      if (!(await r.accounts.insertUser({ id: userId, username: u.username, displayName: titleCase(accountName), now }))) {
        throw new Abort({ code: "USERNAME_TAKEN", message: "Username is taken" });
      }
      if (!(await r.accounts.insertContact({ userId, contact }))) {
        throw new Abort({ code: "CONFLICT", message: "This contact already has an account" });
      }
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
      return issueSession(r, deps.random, { userId, userAgent: i.userAgent, now });
    });
    return ok({ token, userId });
  } catch (e) {
    if (e instanceof Abort) return rejected(e.outcome.code, e.outcome.message);
    throw e;
  }
}
