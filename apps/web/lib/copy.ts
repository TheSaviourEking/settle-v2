/**
 * Shared wording. Every screen that names a payer who gave no name (Home, the arrive moment, the
 * receipt) takes it from here, so they never drift apart.
 */

/** A payer with no stated name, inside a sentence: "Someone paid you". */
export const PAYER_SOMEONE = "Someone";
/** A payer with no stated name, in the receipt's From field. */
export const PAYER_NOT_STATED = "Not stated";

const stated = (name: string | null | undefined): string | undefined => name?.trim() || undefined;

/** The payer as a sentence names them. */
export const payerInSentence = (name: string | null | undefined): string => stated(name) ?? PAYER_SOMEONE;

/** The receipt's From field. `stated` is false when the payer gave no name (an unmatched payment). */
export function payerField(name: string | null | undefined): { name: string; stated: boolean } {
  const n = stated(name);
  return n === undefined ? { name: PAYER_NOT_STATED, stated: false } : { name: n, stated: true };
}

export type WalletStatus = "pending" | "ready" | "needs_review";

/** What Home says while the account cannot receive payments yet; nothing once it can. */
export function walletNotice(status: WalletStatus | undefined): string | undefined {
  if (status === "pending") return "Setting up your account";
  if (status === "needs_review") return "We're finishing setting up your account. You can't receive payments just yet.";
  return undefined;
}
