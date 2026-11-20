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

/** Send, in the designed words. Names are first names; amounts are passed in already formatted. */
export const SEND = {
  pickSmall: "Arrives in seconds between Settle users. You see the small network cost before you send.",
  networkNote: "The network cost goes to the network that carries the money, not to Settle. It's set by the network and can change.",
  noSuchUser: "No one on Settle has that username.",
  onItsWay: (first: string): string => `On its way to ${first}.`,
  arrived: (first: string): string => `${first} has it now.`,
  sameMark: (first: string): string => `${first}'s receipt carries the same mark.`,
  checking: "We're confirming this send. Your money is held until we know, and nothing is lost.",
  backNothingLost: (first: string): string => `${first} wasn't sent anything, and the network cost came back too. Nothing is lost.`,
  backSmall: "You can try again now. If it happens again, we'll look into it and message you.",
  checkingSmall: (first: string): string =>
    `Most checks finish within a few minutes. When it's done, either ${first} has it, or it's all back in your balance. You don't need to do anything.`,
  backInBalance: (total: string): string => `This send didn't go through. ${total} is back in your balance.`,
} as const;
