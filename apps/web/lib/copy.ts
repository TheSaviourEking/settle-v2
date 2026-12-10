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

/**
 * What a transfer being checked says under its status. It never promises a time or an outcome: a check can wait
 * for a person, and the money is held either way.
 */
const CHECKING_SMALL = "We'll tell you as soon as we know. Your money is safe either way, and you don't need to do anything.";
/** Where the dollars are after a refusal before anything was set aside. */
const NOT_SENT = "Nothing was sent, and your dollars are still in your balance.";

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
  checkingSmall: CHECKING_SMALL,
  /** The quote ran out while the code was entered: nothing was set aside. */
  quoteExpired: `The network cost may have changed. ${NOT_SENT} Check the amount and continue for a new one.`,
  /** A quote or a code request failed: no money moves before confirm. */
  failedBeforeSend: `Something went wrong. ${NOT_SENT} Try again.`,
  /** A confirm that got no answer: it may have gone through, so the person checks before trying again. */
  confirmUnclear: "Something went wrong before we heard back. Check your activity before you try again: your dollars are either on their way or still in your balance.",
} as const;

/** Requests, in the designed words. */
export const REQUESTS = {
  small: "Requests also show in your activity on Home. We'll tell you the moment one is paid.",
  /** What a request set aside with "Not now" turns into. `amount` is already formatted. */
  notNow: (first: string, amount: string): string => `You said not now to ${first}'s ${amount} request. Nothing was paid.`,
  askedOnly: "It shows in their requests.",
} as const;

/** A withdrawal's status, outside the crypto screens: no crypto words. `name` is what the person called the address. */
export const WITHDRAW = {
  onItsWay: (name: string): string => `On its way to ${name}.`,
  arrived: (name: string): string => `${name.charAt(0).toUpperCase()}${name.slice(1)} has it now.`,
  checking: (name: string): string => `Your send to ${name} is being checked.`,
  checkingSmall: CHECKING_SMALL,
  backNothingLost: (name: string): string => `Nothing reached ${name}, and the network cost came back too. Nothing is lost.`,
} as const;

/** The crypto withdrawal screens. These are the only words with crypto in them, and they live behind Settings. */
export const CRYPTO = {
  disclosure: "Sending to a crypto wallet?",
  disclosureBody: "You can send your dollars as USDC on Base to a wallet you own. This is open to you at Tier 2.",
  lede: "Send dollars as USDC on Base to a wallet you own. Settle checks every address, and a new address can receive money 24 hours after you add it.",
  empty: "Add the address of a wallet you own. Once it's ready, you can send to it from here.",
  coolingNote: "The wait gives you time to stop an address you didn't add. We'll tell you when it's ready.",
  confirmNote:
    "Money sent to a wallet can't be pulled back, so check this address is yours. The network cost goes to the network that carries the money, not to Settle. It's set by the network and can change.",
  quoteExpired: `The network cost may have changed. ${NOT_SENT} Check the amount and review it again.`,
} as const;
