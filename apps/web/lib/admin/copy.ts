import type { AdminSeverity, AuditWho, OverviewAttention } from "@settle/contracts";

/**
 * The console's words, from the drawing (docs/v2/design/settle-admin.html) where it has them. The console never shows
 * an API message that was written for the command line (those name `--note` and other flags). No provider is named
 * anywhere under apps/web (tools/providerNames.test.ts).
 */

type Detail = Record<string, string>;

/** The in-page confirm (`confirmBlock` in the drawing). */
export const CONFIRM = {
  reasonLabel: "Reason, saved to the audit log",
  reasonPlaceholder: "What happened, and the ticket or incident if there is one",
  emptyReason: "Add a reason. Every change in the console says why.",
  cancel: "Cancel",
  loggedAs: (name: string, role: string) => `Logged as ${name}, ${role}`,
} as const;

/** "Confirm it's you" (sudo), above a confirm when the last passkey check was over 5 minutes ago. */
export const SUDO = {
  title: "Confirm it's you",
  why: "Your last passkey check was more than 5 minutes ago.",
  button: "Use your passkey",
} as const;

export const SIGNIN = {
  title: "Sign in to Settle Admin",
  expired: "You were signed out after 30 minutes without activity.",
  button: "Sign in with your passkey",
  failed: "That passkey didn't work. Try again, or ask an Owner to send you a new invite.",
  /** The admin closed the browser's passkey prompt: nothing went wrong. */
  cancelled: "No passkey was used. Try again when you're ready.",
  small: "For Settle admins only. Your browser asks for your security key, or for the fingerprint, face or PIN of this device.",
} as const;

export const JOIN = {
  title: "Join Settle Admin",
  invited: (inviter: string, role: string) => `${inviter} invited you as ${role}`,
  lede: "Create a passkey to sign in. It can be a security key, or the one built into this phone or laptop.",
  button: "Create your passkey",
  small: "This invite works once and lasts 48 hours.",
  expired: "This invite has expired. Ask an Owner for a new one.",
} as const;

/** Error copy by code. A function builds it from the error's `detail`; undefined falls back to the generic line. */
export const ADMIN_ERROR_COPY: Record<string, string | ((d?: Detail) => string | undefined)> = {
  ADMIN_REASON_REQUIRED: (d) => (d?.["max"] ? `Keep the reason under ${d["max"]} characters.` : CONFIRM.emptyReason),
  ADMIN_REASON_PII: "Name things by id: a reason can't hold an ID, account or phone number, a date or an email.",
  ADMIN_FORBIDDEN: "Your role can't do that.",
  ADMIN_SUDO_REQUIRED: "Confirm it's you with your passkey, then try again.",
  ADMIN_SESSION_EXPIRED: "Your session ended. Sign in again.",
  ADMIN_SIGNIN_FAILED: SIGNIN.failed,
  ADMIN_INVITE_INVALID: JOIN.expired,
  ADMIN_LAST_OWNER: "There must always be one Owner. Make someone else an Owner first.",
  ADMIN_LAST_PASSKEY: "This is your last passkey. Add another before you revoke it.",
  NOT_FROZEN: "This user isn't frozen.",
  UNFREEZE_REFUSED: (d) => (d?.["lines"] ? `Not unfrozen. The contact check found:\n${d["lines"]}` : "Not unfrozen. Decide it from Compliance cases."),
  CONTACT_IN_USE: "That contact now belongs to another account. Nothing was changed.",
  CONFLICT: "That has already been done. Nothing was changed.",
  RECON_RUNNING: "A reconciliation run is already under way.",
  RECON_CASE_RESOLVED: "This case is already resolved.",
  ADJUSTMENT_NOT_PENDING: "This adjustment has already been decided.",
  ADJUSTMENT_SAME_ADMIN: "A different admin must approve an adjustment you proposed.",
  ADJUSTMENT_NEEDS_OWNER: "An adjustment this large needs an Owner to approve it.",
  ADJUSTMENT_TOO_LARGE: "That is over the largest adjustment allowed, or over this case's amount.",
  ADJUSTMENT_EXPIRED: "This adjustment expired. Propose it again.",
  ADJUSTMENT_INSUFFICIENT: "The account doesn't hold enough for this adjustment.",
  CONFIG_UNCHANGED: "That is the value already in place.",
  CONFIG_SCHEDULE_PENDING: "A change to this setting is already scheduled. Cancel it first.",
  CONFIG_INVALID: "That value is outside what this setting allows.",
  CONFIG_CONFIRM_REQUIRED: "Type the setting's new value to confirm.",
  RATE_LIMITED: "Too many at once. Wait a little and try again.",
  NOT_FOUND: "Not found. Check the link, or search from the top bar.",
  NETWORK: "We couldn't reach Settle Admin. Check your connection and try again.",
};

export const GENERIC_ERROR = "Something went wrong. Nothing was changed. Try again.";

/** Codes whose API message says more than the console's own line can. */
const SERVER_WORDED: ReadonlySet<string> = new Set(["CONFLICT"]);

/** An API message the console may show: none written for the command line (they name flags such as `--note`). */
const showable = (m: string | undefined): m is string => !!m && !/--\w/.test(m);

/** The console's words for an error code: its own copy, else the API's message when it is fit to show, else a generic line. */
export function adminErrorText(code: string, apiMessage?: string, detail?: Detail): string {
  // A conflict's own words name what is in the way (the pending adjustment, the scheduled change): show them.
  if (SERVER_WORDED.has(code) && showable(apiMessage)) return apiMessage;
  const local = ADMIN_ERROR_COPY[code];
  const own = typeof local === "function" ? local(detail) : local;
  return own ?? (showable(apiMessage) ? apiMessage : GENERIC_ERROR);
}

/** Who did something, in an audit or case row: an admin by name, never a broken admin link for the system or the CLI. */
export function whoText(w: AuditWho): string {
  if ("system" in w) return "System";
  if ("cli" in w) return "Command line";
  return w.name;
}

export const SEVERITY_LABEL: Record<AdminSeverity, string> = { critical: "Critical", warn: "Warn", info: "Info" };

/** The worker loops' names on the overview ("Provider health"). */
const LOOPS: Record<string, string> = {
  payouts: "Payout tracking",
  poll: "Deposit tracking",
  transfers: "Send tracking",
  recon: "Reconciliation",
  outbox: "Notifications",
  kyc: "Identity checks",
  statements: "Monthly statements",
  monitors: "Money monitors",
  sanctions: "Screening lists",
  retention: "Data retention",
};
export const loopLabel = (name: string): string => LOOPS[name] ?? name;

export const ATTENTION_LABEL: Record<OverviewAttention["kind"], string> = {
  stuck_payout: "Stuck cash-out",
  failed_refund_pending: "Failed, refund pending",
  dead_letter: "Dead letter",
  adjustment_waiting: "Adjustment waiting",
};

export const ATTENTION_NEXT: Record<OverviewAttention["kind"], string> = {
  stuck_payout: "Check status with the provider",
  failed_refund_pending: "Refund posts when the provider confirms",
  dead_letter: "Outbox message out of retries",
  adjustment_waiting: "Needs a second admin to approve",
};

/** The user page (`vUser` in the drawing). */
export const USER = {
  freeze: "Freeze user",
  unfreeze: "Unfreeze user",
  unlock: "Unlock code lockout",
  reprovision: "Send wallet provisioning again",
  note: "Add internal note",
  readOnly: "Read-only. Actions need Support or above.",
  freezeTitle: (name: string) => `Freeze ${name}?`,
  freezeWhy: "They can still sign in, see their balance and get paid. Nothing can leave their account until it is unfrozen.",
  unfreezeTitle: (name: string) => `Unfreeze ${name}?`,
  unfreezeWhy: "They can send and cash out again. If they were frozen after “It wasn't me”, decide it from Compliance cases: that checks their contacts first.",
  unlockTitle: (name: string) => `Unlock code lockout for ${name}?`,
  unlockWhy: "They were locked out after too many wrong codes. Unlocking lets them request a new code now. Confirm who you spoke to.",
  reprovisionTitle: "Send wallet provisioning again?",
  reprovisionWhy: "Asks the provider to create the deposit addresses again. Existing addresses keep working; nothing is moved.",
  noteTitle: "Add an internal note",
  noteWhy: "Only admins see notes. Users never do.",
  notePlaceholder: "The note, for example: Called about a missing payment, ticket S-4480",
  revealTitle: (field: string) => `Reveal ${field}?`,
  revealWhy: "Your name, the reason and the time are saved to the audit log.",
  revealPlaceholder: "Why you need to see it, for example: Caller asked to confirm the email on file, ticket S-4480",
  revealCap: "You've revealed 20 fields this hour. Nothing was shown. Try again later, or ask an Owner.",
  hidesIn: "Hides in 60 s",
} as const;
