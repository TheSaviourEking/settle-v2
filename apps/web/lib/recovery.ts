import { ApiError } from "./api";
import { unlockTime } from "./cashout";
import { ID_NAMES, MONEY_OUT, PHONE_RULES, type IdKind } from "./copy";

/*
 * Account recovery (/recover) and "It wasn't me" (/not-me): the state the page keeps, and the words for each answer.
 * The API answers only `{ step }` (`{}` at the bank form) and never a name or a contact (C18), so the page shows
 * none it wasn't typed. BANK_ACCOUNT_UNRESOLVED and PROVIDER_UNAVAILABLE are scrubbed by the API on these routes, so
 * their words are chosen here by code; every other refusal shows the API's own message as it comes.
 */

/** Where an attempt stands, as the API answers it. */
export const RECOVERY_STEPS = ["identity", "contact", "verify", "awaiting_review", "done", "dead"] as const;
export type RecoveryStep = (typeof RECOVERY_STEPS)[number];
export const isRecoveryStep = (s: unknown): s is RecoveryStep => typeof s === "string" && (RECOVERY_STEPS as readonly string[]).includes(s);

/**
 * Whether the photo-of-ID route is offered, as `POST /v1/recovery/start` and `GET /v1/recovery` answer it (`photo`).
 * Anything but `true` hides it: an answer without it (an older API) offers no route a person could not finish.
 */
export const photoOffered = (answer: unknown): boolean => typeof answer === "object" && answer !== null && (answer as { photo?: unknown }).photo === true;

/** The way the person proved who they are on this page: their NIN or BVN, or a photo of their ID. */
export type Route = "id" | "photo";
/** The screens of the flow. `done` reads /me to choose between the held screen and "sign in". */
export type View = "start" | "bank" | "id" | "photo" | "contact" | "code" | "done" | "waiting" | "dead";

/** The screen for an API state. `{}` (no step) is the bank form; `identity` is the route this page took, else the ID. */
export function viewOf(step: RecoveryStep | undefined, route: Route | null): View {
  switch (step) {
    case undefined:
      return "bank";
    case "identity":
      return route === "photo" ? "photo" : "id";
    case "contact":
      return "contact";
    case "verify":
      return "code";
    case "done":
      return "done";
    case "awaiting_review":
      return "waiting";
    case "dead":
      return "dead";
  }
}

/**
 * Which waiting words: the photo route this page took ("We're checking your ID", one copy for every account), the
 * ID route this page took (a person, no time), or after a reload, when the route is unknown (no time, no reason).
 */
export type WaitingKind = "photo" | "person" | "reload";
export const waitingKind = (route: Route | null): WaitingKind => (route === "photo" ? "photo" : route === "id" ? "person" : "reload");

export const RECOVERY_TRIES = 3;
/** Tries left after `seen` no-match refusals this page has seen in this attempt; null when the page can't know (a reload). */
export const triesLeft = (seen: number, known: boolean): number | null => (known ? Math.max(0, RECOVERY_TRIES - seen) : null);

const SAFE = "Your money is safe.";

/** The API's no-match words with the tries left put before its money line; as they came when the count is unknown. */
export function triesLine(message: string, left: number | null): string {
  if (left === null) return message;
  const tries = left === 1 ? "1 try left." : `${left} tries left.`;
  const tail = ` ${SAFE}`;
  return message.endsWith(tail) ? `${message.slice(0, -tail.length)} ${tries}${tail}` : `${message} ${tries}`;
}

/** The page's own words, where the drawing chooses them by code or the API sends none. */
export const RECOVERY_COPY = {
  /** BANK_ACCOUNT_UNRESOLVED: it says nothing about whether the account is on Settle. */
  bankUnresolved: "We couldn't find that bank account. Check the bank and the number and try again.",
  /** PROVIDER_UNAVAILABLE at the bank step. */
  bankDown: `We couldn't check that bank account right now. Try again shortly. ${SAFE}`,
  /** PROVIDER_UNAVAILABLE when the code is sent. */
  sendFailed: `We couldn't send the code. Try again shortly. ${SAFE}`,
  /** CONFLICT: the attempt was further on, and the page goes there. */
  resumed: `You'd already got this far on this recovery, so you're back on this step. ${SAFE}`,
  /** No answer at all (offline, or a server error). */
  noAnswer: `We couldn't reach Settle just now. ${SAFE} Try again.`,
  /** The third failed try, for every account. */
  deadTitle: "For your safety, this attempt has ended.",
  deadLede: `Start again with a photo of your ID, or try your number again tomorrow. ${SAFE}`,
  /** The same, when the photo route is not offered. */
  deadLedeNoPhoto: `Try your number again tomorrow. ${SAFE}`,
  /** The bank list didn't load. */
  banksFailed: `We couldn't load the banks just now. ${SAFE} Try again.`,
} as const;

/** The words under the ended attempt's title: the photo route is named only when it is offered. */
export const deadLede = (photo: boolean): string => (photo ? RECOVERY_COPY.deadLede : RECOVERY_COPY.deadLedeNoPhoto);

/** The help under the ID field. */
export const idHelp = `Use the ${ID_NAMES.nin} or ${ID_NAMES.bvn} you verified with. If you never verified one, use your ${ID_NAMES.nin}.`;

/** Before anything is sent: an ID is 11 digits. */
export const idLengthError = (kind: IdKind, typed: string): string | null => (typed.length === 11 ? null : `A ${ID_NAMES[kind]} is 11 digits. This one has ${typed.length}.`);

/** Which step a refusal came from: it decides where the words go. */
export type At = "start" | "bank" | "id" | "photo" | "contact" | "code";

export type Refusal =
  /** Stay on this step and say why: on the field, or under the form. `resend` offers a new code. */
  | { kind: "here"; on: "field" | "form"; text: string; resend?: true }
  /** RECOVERY_NO_MATCH: on the field, counted toward the tries left. */
  | { kind: "noMatch"; text: string }
  /** The third failed try ended the attempt. */
  | { kind: "dead" }
  /** The attempt ended (RECOVERY_EXPIRED) or recovery is off (RECOVERY_OFF): back to the start, in the API's words. */
  | { kind: "start"; text: string; off: boolean }
  /** CONFLICT: the attempt is at `step` (the bank form without one); the page goes there and says so calmly. */
  | { kind: "resume"; step: RecoveryStep | undefined; text: string }
  /** CONTACT_IN_USE: back at the contact form, on the field. */
  | { kind: "contact"; text: string }
  /** The photo route is not offered (VERIFICATION_UNAVAILABLE, `detail.kind` "document"): hide it, back at the ID step. */
  | { kind: "noPhoto"; text: string };

const NO_ANSWER_CODES = new Set(["NETWORK", "INTERNAL", "UNKNOWN"]);

/** The API's own message: `api()` may have put its local copy in `message` (CODE_INVALID). */
const said = (e: ApiError): string => e.apiMessage ?? e.message;

/** What the page does with a refusal at a step. */
export function refusalOf(at: At, e: unknown): Refusal {
  if (!(e instanceof ApiError) || e.status === 0 || NO_ANSWER_CODES.has(e.code)) return { kind: "here", on: "form", text: RECOVERY_COPY.noAnswer };
  switch (e.code) {
    case "RECOVERY_OFF":
      return { kind: "start", text: said(e), off: true };
    case "RECOVERY_EXPIRED":
      return { kind: "start", text: said(e), off: false };
    case "CONFLICT": {
      const step = e.detail?.["step"];
      return { kind: "resume", step: isRecoveryStep(step) ? step : undefined, text: RECOVERY_COPY.resumed };
    }
    case "RECOVERY_NO_MATCH":
      return e.detail?.["step"] === "dead" ? { kind: "dead" } : { kind: "noMatch", text: said(e) };
    case "BANK_ACCOUNT_UNRESOLVED":
      return { kind: "here", on: "field", text: RECOVERY_COPY.bankUnresolved };
    case "PROVIDER_UNAVAILABLE":
      return { kind: "here", on: "form", text: at === "bank" ? RECOVERY_COPY.bankDown : RECOVERY_COPY.sendFailed };
    case "CONTACT_IN_USE":
      return { kind: "contact", text: said(e) };
    case "CODE_EXPIRED":
      return { kind: "here", on: "field", text: said(e), resend: true };
    case "VERIFICATION_UNAVAILABLE":
      if (e.detail?.["kind"] === "document") return { kind: "noPhoto", text: said(e) };
  }
  const onField = at === "id" || (at === "contact" && e.code === "VALIDATION") || (at === "code" && (e.code === "CODE_INVALID" || e.code === "VALIDATION"));
  return { kind: "here", on: onField ? "field" : "form", text: said(e) };
}

export type ContactMode = "email" | "phone";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const E164 = /^\+[1-9]\d{7,14}$/;

/** The contact as the API takes it (an email, or an E.164 phone), or what to fix first. */
export function contactBody(mode: ContactMode, typed: string): { ok: true; contact: string } | { ok: false; error: string } {
  const v = typed.trim();
  if (mode === "email") {
    if (EMAIL.test(v)) return { ok: true, contact: v };
    return { ok: false, error: !v ? "Enter your email." : !v.includes("@") ? "That email is missing an @." : "Check the part after the @. It should look like example.com." };
  }
  const compact = v.replace(/[\s()-]/g, "");
  if (E164.test(compact)) return { ok: true, contact: compact };
  if (PHONE_RULES.local.test(compact)) return { ok: true, contact: `${PHONE_RULES.dial}${compact.slice(1)}` };
  return { ok: false, error: `Phone numbers here have 11 digits, like ${PHONE_RULES.example}.` };
}

/** The contact typed on this page, masked as the design shows it: "a···@gmail.com", "0812 ··· 3017". */
export function maskTyped(contact: string): string {
  const at = contact.indexOf("@");
  if (at > 0) return `${contact[0]}···${contact.slice(at)}`;
  const d = contact.replace(/\D/g, "");
  return `${d.slice(0, 4)} ··· ${d.slice(-4)}`;
}

/** The held screen keys on `locked` (a freeze wins), and names a time only when /me has one. A time alone is no lock. */
export type Held = { kind: "timed"; at: string } | { kind: "notime" } | { kind: "frozen" } | { kind: "open" };
export function heldOf(me: { frozen: boolean; locked: boolean; moneyOutLockedUntil: string | null }): Held {
  if (me.frozen) return { kind: "frozen" };
  if (!me.locked) return { kind: "open" };
  return me.moneyOutLockedUntil ? { kind: "timed", at: me.moneyOutLockedUntil } : { kind: "notime" };
}

/** The held screen's line. */
export function heldLine(h: Held, now: Date = new Date()): string | null {
  switch (h.kind) {
    case "timed":
      return `${SAFE} Cash-outs and sends unlock at ${unlockTime(h.at, now)}.`;
    case "notime":
      return `${MONEY_OUT.heldNoTimeTitle} ${MONEY_OUT.heldNoTimeBody}`;
    case "frozen":
      return `${MONEY_OUT.frozenTitle} Your balance is safe.`;
    case "open":
      return null;
  }
}

/** Time left until the unlock, "23:59:12 left". */
export function leftText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)} left`;
}

/** When money can leave, "14:32, 17 Nov". */
export function fromText(iso: string): string {
  const at = new Date(iso);
  const t = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
  return `${t}, ${at.getDate()} ${at.toLocaleDateString("en-GB", { month: "short" })}`;
}

/** "It wasn't me": the view a status (or a NOT_ME_USED refusal's `detail.state`) names. Anything else reads as expired. */
export type NotMeView = "live" | "used" | "expired";
export const notMeViewOf = (s: unknown): NotMeView => (s === "live" || s === "used" ? s : "expired");

/**
 * What a press put back, as `POST /v1/not-me` answers it (`restored`): all the old sign-in details, some of them, or
 * none (the link was for an older change). Anything else reads as `none`, so the page never says details are back
 * when it can't know.
 */
export type NotMeRestored = "all" | "partial" | "none";
export const restoredOf = (answer: unknown): NotMeRestored => {
  const r = typeof answer === "object" && answer !== null ? (answer as { restored?: unknown }).restored : undefined;
  return r === "all" || r === "partial" ? r : "none";
};

/** The done screen's title and its first line (a bold lead, then the rest), by what was put back. No contact is named. */
export const NOT_ME_DONE: Record<NotMeRestored, { title: string; lead: string; rest: string }> = {
  all: { title: "We've stopped it. Your money is safe.", lead: "Your old sign-in details are back.", rest: "Your codes go where they went before." },
  partial: {
    title: "We froze your money. It's safe.",
    lead: "Some of your old sign-in details are back.",
    rest: "We couldn't put the others back yet. We'll contact you.",
  },
  none: { title: "We froze your money. It's safe.", lead: "Your sign-in details weren't changed back yet.", rest: "We'll contact you." },
};
