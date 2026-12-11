import type { Repos } from "@settle/ports";
import { contactsLine } from "../recovery/unfreeze.js";

/**
 * The vendor's verdict carried in a document check's `providerRef` (`doc_{checkId}:{verdict}`), or `none` when the
 * reference carries none. Unauthenticated text: shown to a person, never acted on.
 */
export function documentVerdictOf(providerRef: string | null): string {
  const m = providerRef === null ? null : /:([a-z_]{1,32})$/.exec(providerRef);
  return m?.[1] ?? "none";
}

/**
 * What a person deciding a document check has to go on, one line each, masked: the vendor's verdict, the names the
 * user's verified bank accounts carry (the account's verified legal name), and for a recovery document its attempt
 * (step, route and the step-1 bank account, masked) and the account's contacts, the old contacts to call first. Null
 * for a check that is not a document. Reads personal data: the caller audits it in the same transaction
 * (`ops:kyc:decide` as `kyc:decide:read`, the console as `case:read`).
 */
export async function documentEvidence(r: Repos, checkId: string): Promise<string[] | null> {
  const c = await r.compliance.checkById(checkId);
  if (!c || c.kind !== "document") return null;
  const lines = [`document ${c.id} for ${c.purpose}: ${c.status}; vendor verdict ${documentVerdictOf(c.providerRef)}`];
  if (c.userId === null) return [...lines, "no user: the attempt resolved no account, so this check can only be rejected"];
  const accounts = await r.accounts.listBankAccountsPublic(c.userId);
  lines.push(`verified name: ${[...new Set(accounts.map((a) => a.accountName))].join("; ") || "none"}`);
  if (c.purpose !== "recovery") return lines;
  const a = await r.recovery.attemptByDocumentCheck(c.id);
  if (!a) return [...lines, "no recovery attempt: approve rejects it instead"];
  const bank = accounts.find((b) => b.id === a.bankAccountId);
  const route = a.documentCheckId === null ? "identity" : "document";
  lines.push(`recovery ${a.id} at ${a.step} via ${route}; bank ${bank ? `${bank.bankCode} ···${bank.last4} (${bank.accountName})` : "not a verified account of the user"}`);
  lines.push(`call the account's contacts before approving: ${contactsLine(await r.accounts.contactsOf(c.userId))}`);
  return lines;
}
