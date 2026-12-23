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

/** Send, in the designed words. Names are whole display names (`nameText`); amounts are passed in already formatted. */
export const SEND = {
  pickSmall: "Arrives in seconds between Settle users. You see the small network cost before you send.",
  networkNote: "The network cost goes to the network that carries the money, not to Settle. It's set by the network and can change.",
  noSuchUser: "No one on Settle has that username.",
  onItsWay: (name: string): string => `On its way to ${name}.`,
  arrived: (name: string): string => `${name} has it now.`,
  sameMark: (name: string): string => `${name}'s receipt carries the same mark.`,
  checking: "We're confirming this send. Your money is held until we know, and nothing is lost.",
  backNothingLost: (name: string): string => `${name} wasn't sent anything, and the network cost came back too. Nothing is lost.`,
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
  notNow: (name: string, amount: string): string => `You said not now to ${name}'s ${amount} request. Nothing was paid.`,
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

/*
 * The country config (Nigeria, the only market so far). Every ID name in the web comes from here, never from a
 * literal in a component, so another market changes one table. The API keeps the same names (`ID_NAMES` in the
 * application's compliance country file); the web does not depend on that package, so it holds its own copy.
 */
export type IdKind = "nin" | "bvn";
export const ID_NAMES: Readonly<Record<IdKind, string>> = { nin: "NIN", bvn: "BVN" };
/** What a Tier 3 check verifies, as copy names it. */
export const DOCUMENT_NAME = "ID document";
/** Whose rules ask for the Tier 2 IDs. */
export const COUNTRY_RULES = "Nigerian rules";
/** Some IDs by name, in the order given: "NIN", "NIN and BVN". */
export const joinIdNames = (kinds: readonly IdKind[]): string => kinds.map((k) => ID_NAMES[k]).join(" and ");
export const isIdKind = (k: unknown): k is IdKind => k === "nin" || k === "bvn";

/** Phone numbers as people in this market type them: 11 digits from 0, sent to the API as E.164. */
export const PHONE_RULES = { dial: "+234", local: /^0\d{10}$/, example: "0803 000 0000" } as const;

export const SUPPORT_EMAIL = "support@settleme.cash";

/** A message cut where the support address appears, so a page can make each one a mailto link. */
export function linkSupport(text: string): Array<string | { email: string }> {
  const parts = text.split(SUPPORT_EMAIL);
  const out: Array<string | { email: string }> = [];
  parts.forEach((p, i) => {
    if (i > 0) out.push({ email: SUPPORT_EMAIL });
    if (p) out.push(p);
  });
  return out;
}

/** Why money can't leave, as Home, Cash out and Send say it. Frozen wins over held, held over paused. */
export const MONEY_OUT = {
  frozenTitle: "Money can't leave your account while we check something.",
  frozenBody: "Your balance is safe. We'll message you. Getting paid works as normal.",
  frozenNote: "Cash out and Send are off while we check. Your link still works.",
  /** ACCOUNT_FROZEN, when a money flow is refused. */
  frozenRefusal: "Money can't leave your account while we check something. Your balance is safe, and getting paid still works.",
  heldTitle: "Your money is safe.",
  heldBody: (at: string): string => `Cash-outs and sends unlock at ${at}, a day after your sign-in details changed.`,
  heldNote: (at: string): string => `Cash out and Send open at ${at}. Getting paid works as normal.`,
  /** A lock with no valid end: no time is named. */
  heldNoTimeTitle: "Money can't leave your account right now.",
  heldNoTimeBody: "Your balance is safe.",
  heldNoTimeNote: "Cash out and Send are off for now. Getting paid works as normal.",
  pausedSends: "Sending is paused right now. Your dollars are safe.",
  pausedPayouts: "Cash-outs are paused right now. Your dollars are safe.",
  pausedBoth: "Sending and cash-outs are paused right now. Your dollars are safe.",
  pausedBody: "Getting paid works as normal.",
} as const;

/** Settings › Verify, Limits and Recovery, in the designed words. ID names come from the country config above. */
export const VERIFY = {
  safe: "Your balance and limits are unchanged.",
  /** No answer at all from a verify try (offline, or a server error): nothing changed. */
  noAnswer: "We couldn't check your details just now. Your balance and limits are unchanged. Try again.",
  nameMismatchSupport: `If it should match, email ${SUPPORT_EMAIL}.`,
  help: { nin: `It's on your ${ID_NAMES.nin} slip or national ID card.`, bvn: "Dial *565*0# from the phone number your bank has." } as Readonly<Record<IdKind, string>>,
  heldHelp: (k: IdKind): string => `The ${ID_NAMES[k]} already on your account. Type it again so we can check the two together.`,
  under: (kinds: readonly IdKind[]): string =>
    kinds.includes("bvn")
      ? `Your ${ID_NAMES.nin} gives us your name and date of birth. Your ${ID_NAMES.bvn} must belong to the same person.`
      : `Your ${ID_NAMES.nin} gives us your name and date of birth.`,
  /** Why a missing ID is asked for: both IDs while the rules ask for the BVN too, else the NIN alone. */
  missingLede: (bothAsked: boolean): string =>
    `Your limits stay the same. ${COUNTRY_RULES} ask for ${bothAsked ? `both your ${ID_NAMES.nin} and your ${ID_NAMES.bvn}` : `your ${ID_NAMES.nin}`}.`,
  formLede: (kinds: readonly IdKind[]): string => `Add your ${joinIdNames(kinds)}. It takes about two minutes.`,
  reviewTitle: "We need a little longer to check.",
  reviewLede: "The result will show in Settle within a day. Your balance and limits are unchanged, and getting paid works as normal.",
  offTitle: "We can't check this right now.",
  offLede: "Your balance is safe. Your limits stay as they are, and getting paid works as normal.",
  whyTitle: "Why we ask",
  why: "Settle is a registered company. Before larger amounts move, the rules say we have to know who you are.",
  keep: "the numbers, encrypted, and that they matched. Nobody sees them, including people who pay you.",
  cant: "they don't let us see your bank accounts or balances, or move money.",
  addressMissing: "Add your street address, city and state in Nigeria. Your balance and limits are unchanged.",
  tier3Lede: `Your address, then a photo of your ${DOCUMENT_NAME} and a selfie. A person checks them, most within an hour.`,
  tier3AddressNote: "Tell us where you live now. We don't ask for a bill or a letter.",
  tier3PhotoLede: "Then a selfie. A person at Settle checks them against your bank name. Most are done within an hour, always within a day.",
  tier3SentTitle: "Sent for checking.",
  tier3SentLede: `A person at Settle checks your ${DOCUMENT_NAME} against your bank name. Most are done within an hour, always within a day. The result will show in Settle.`,
} as const;

/** The Share page. */
export const SHARE = {
  title: "Share your link",
  sheetTitle: "Pay me on Settle",
  sheetFailed: "Sharing didn't open. Copy the link instead.",
  pictureFailed: "We couldn't get this picture just now.",
} as const;
