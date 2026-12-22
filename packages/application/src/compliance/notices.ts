import { formatUsd, parseUsd, usd, type FeatureFlags, type NotifyTemplate } from "@settle/contracts";
import { lagosDayStart, missingTier2Ids, moneyOutBlock, tiersOpenAbove, userAvailable } from "@settle/domain";
import type { CheckKind, Clock, ContactRef, ErrorReporter, Logger, Repos, UnitOfWork } from "@settle/ports";
import { createHmac } from "node:crypto";
import { sha256Hex } from "../identity/crypto.js";
import { isId } from "../links/links.js";
import { prefsOf } from "../notify/prefs.js";
import { moneyOutToday } from "../payouts/options.js";
import { DOCUMENT_NAME, ID_NAMES, tier2IdsPhrase } from "./country.js";

/** The worker topic for limits and verification mail (email only, to the person's current email). */
export const NOTIFY_COMPLIANCE = "notify.compliance";

/** What goes in the outbox for `notify.compliance`: ids and non-personal facts only, never a number or a name. */
export type CompliancePayload =
  /**
   * A Tier 2 (a NIN and BVN pair: `nin_bvn`; or one ID) or Tier 3 (document) check raised the tier. Keyed
   * `identity_verified:{checkId}` (a pair's NIN row).
   */
  | { template: "identity_verified"; userId: string; checkId: string; kind: CheckKind | "nin_bvn"; tier: 2 | 3; verifiedAt: string }
  /**
   * A check is waiting on a person, keyed `verification_review:{checkId}`; or, with `refused`, it did not pass,
   * keyed `verification_review:{checkId}:refused`. `refusedKind` picks the refusal's words: a `document`, an `id`
   * held by the person screen, or an `id_pair` whose records did not agree. A refusal without it is a document's.
   */
  | { template: "verification_review"; userId: string; checkId: string; refused?: true; refusedKind?: "document" | "id" | "id_pair" }
  /**
   * The money-out limit of the Lagos day `day` (`YYYY-MM-DD`) was reached (`limit: "reached"`), or something was
   * refused because it would go over it (`"over"`), as it stood when queued. Without `limit` (queued before it was
   * recorded) which of the two is read at send time. Once per user and day (D17).
   */
  | { template: "limit_reached"; userId: string; day: string; limit?: "reached" | "over" };

export type ComplianceNotice =
  | { send: true; to: string; template: CompliancePayload["template"]; data: Record<string, string> }
  /**
   * Nothing to send: no such user, no email contact (this mail is email only), a limit notice for a day that has ended,
   * or one to a person who has switched Limits off.
   */
  | { send: false; reason: "no_user" | "no_email" | "moved_on" | "turned_off" };

/** The Lagos calendar day of `now` (UTC+1, no daylight saving), as `YYYY-MM-DD`. */
export const lagosDay = (now: Date): string => new Date(lagosDayStart(now).getTime() + 3_600_000).toISOString().slice(0, 10);

/** Symbols are part of the copy: amounts go in bare ("1,648.50"). */
const bare = (formatted: string): string => formatted.replace(/^\$/, "");
/** A configured limit as copy shows it: "2000.00" as "2,000". */
export const limitText = (decimal: string): string => bare(formatUsd(parseUsd(decimal))).replace(/\.00$/, "");

/** The tier the person could verify for next, if it is switched on: "" when there is none. */
function nextTierOf(tier: number, flags: FeatureFlags): "" | "2" | "3" {
  const next = tiersOpenAbove(tier, flags)[0];
  return next === undefined ? "" : next === 2 ? "2" : "3";
}

/**
 * What a person can be asked for to raise their limit, read in the caller's transaction: the next tier and what it
 * takes, or neither. A user at Tier 2 or above still missing a Tier 2 ID is asked for nothing: Tier 3 waits for the
 * ID, and a money moment never asks for it (D20).
 */
export async function raiseAsk(r: Repos, userId: string, tier: number, flags: FeatureFlags): Promise<{ nextTier: "" | "2" | "3"; ask: string; idNames: string }> {
  const missing = tier >= 2 ? missingTier2Ids(await r.compliance.kycStatus(userId), flags.tier2RequiresBvn) : [];
  const nextTier = missing.length > 0 ? "" : nextTierOf(tier, flags);
  const idNames = tier2IdsPhrase(flags.tier2RequiresBvn);
  return { nextTier, idNames, ask: nextTier === "2" ? `Verify your ${idNames}` : nextTier === "3" ? `Add an ${DOCUMENT_NAME}` : "" };
}

/**
 * The email for one limits or verification moment, read fresh at send time. A limit notice for a Lagos day
 * that has already ended is not sent: the limit has reset, so "you've reached today's limit" would be untrue.
 */
export async function complianceNotice(deps: { uow: UnitOfWork; clock: Clock; webOrigin: string }, p: CompliancePayload): Promise<ComplianceNotice> {
  const now = deps.clock.now();
  if (p.template === "limit_reached" && lagosDay(now) !== p.day) return { send: false, reason: "moved_on" };
  return deps.uow.run(async (r): Promise<ComplianceNotice> => {
    const profile = await r.accounts.getCashoutProfile(p.userId);
    if (!profile) return { send: false, reason: "no_user" };
    const email = (await r.accounts.contactsOf(p.userId)).find((c) => c.kind === "email");
    if (!email) return { send: false, reason: "no_email" };
    // Read at send time. Identity results have no switch: they always go.
    if (p.template === "limit_reached" && !(await prefsOf(r, p.userId)).limits) return { send: false, reason: "turned_off" };
    const send = (data: Record<string, string>): ComplianceNotice => ({ send: true, to: email.value, template: p.template, data });
    if (p.template === "verification_review") {
      if (!p.refused) return send({});
      const refusedKind = p.refusedKind ?? "document";
      // A pair's refusal names both kinds of ID. `ninLabel` and `bvnLabel` are the country config's ID labels ("NIN",
      // "BVN"), never a person's name: the BVN record in a rejected pair belongs to someone else.
      return send(refusedKind === "id_pair" ? { refused: "true", refusedKind, ninLabel: ID_NAMES.nin, bvnLabel: ID_NAMES.bvn } : { refused: "true", refusedKind });
    }
    const tiers = (await r.config.effective("limit_tiers", now)).value.tiers;
    const flags = (await r.config.effective("feature_flags", now)).value;
    if (p.template === "identity_verified") {
      const next = nextTierOf(p.tier, flags);
      return send({
        // The seed of the person's Mark.
        username: (await r.accounts.getProfile(p.userId))?.username ?? "",
        tier: String(p.tier),
        dailyUsd: limitText(tiers[String(p.tier) as "2" | "3"].dailyUsd),
        nextDailyUsd: next ? limitText(tiers[next].dailyUsd) : "",
        idName: p.kind === "document" ? DOCUMENT_NAME : p.kind === "nin_bvn" ? tier2IdsPhrase(true) : ID_NAMES[p.kind],
        verifiedAt: p.verifiedAt,
        url: deps.webOrigin,
      });
    }
    // With nothing to ask for, the email says when the limit resets.
    const { nextTier, idNames, ask } = await raiseAsk(r, p.userId, profile.tier, flags);
    const moved = await moneyOutToday(r, p.userId, now);
    // A refusal queues this notice too, and it can come with the day's limit not yet reached: the words then differ.
    const below = moved < parseUsd(tiers[String(profile.tier) as "1" | "2" | "3"].dailyUsd);
    const under = p.limit === undefined ? below : p.limit === "over";
    return send({
      ...(under ? { under: "true" } : {}),
      // Reached when it was queued, and some of it has since come back: today's figure is no longer the limit.
      ...(p.limit === "reached" && below ? { released: "true" } : {}),
      moved: bare(formatUsd(moved)),
      balance: bare(formatUsd(usd(await r.ledger.balance(userAvailable(p.userId))))),
      tier: String(profile.tier),
      t1: limitText(tiers["1"].dailyUsd),
      t2: limitText(tiers["2"].dailyUsd),
      t3: limitText(tiers["3"].dailyUsd),
      nextTier,
      // The Tier 2 row of the table, and what the next tier asks for.
      idNames,
      nextAsk: ask,
      verifyUrl: `${deps.webOrigin}/settings/verify`,
    });
  });
}

/**
 * Who the "money can leave again" notice goes to: the account's contacts now. `held_again` when a freeze or a lock
 * stops money by the time it is sent, so it is never untrue.
 */
export async function unfrozenNotice(
  deps: { uow: UnitOfWork; clock: Clock },
  userId: string,
): Promise<{ ok: true; recipients: ContactRef[] } | { ok: false; reason: "no_user" | "held_again" }> {
  const now = deps.clock.now();
  return deps.uow.run(async (r) => {
    const profile = await r.accounts.getCashoutProfile(userId);
    if (!profile) return { ok: false, reason: "no_user" };
    if (moneyOutBlock(profile, now) !== null) return { ok: false, reason: "held_again" };
    return { ok: true, recipients: await r.accounts.contactsOf(userId) };
  });
}

/** The Security notices about a recovery's contact change. Their payload is `{ template, changeId, channel }`: ids only. */
export const CONTACT_CHANGE_TEMPLATES = ["contact_changed", "recovery_complete", "account_frozen"] as const satisfies readonly NotifyTemplate[];
export type ContactChangeTemplate = (typeof CONTACT_CHANGE_TEMPLATES)[number];

/**
 * The "It wasn't me" token of a contact change (D13): base64url(HMAC-SHA256(secret, changeId)). Derived, never
 * stored: the change row keeps only its SHA-256, and the outbox only the change id.
 */
export const notMeToken = (secret: string, changeId: string): string => createHmac("sha256", secret).update(changeId).digest("base64url");

/** A contact as a recovery notice may show it to the account's other contacts: "a···@gmail.com", "···2233". */
export function maskContact(c: ContactRef): string {
  if (c.kind === "phone") return `···${c.value.slice(-4)}`;
  const at = c.value.lastIndexOf("@");
  return at <= 0 ? "···" : `${c.value.slice(0, 1)}···${c.value.slice(at)}`;
}

export type ContactChangeNotice =
  | { ok: true; recipients: ContactRef[]; data: Record<string, string> }
  | { ok: false; reason: "no_change" | "no_secret" | "token_mismatch" };

/**
 * Who a recovery notice goes to and what it says. Recipients come from the change's own snapshot, never the
 * account's current contacts (after a recovery those are the new one only; pre-flight C3, C4):
 * `contact_changed` and `account_frozen` go to the contacts the change replaced, `recovery_complete` to the new
 * contact. `contact_changed` carries the not-me token, so without the secret it is not built at all, and a token
 * whose hash is not the one the change stored (a secret other than the one that completed it, ATO-2) is never
 * sent: it is logged at error level by change id and reported (`token_mismatch`).
 */
export async function contactChangeNotice(
  deps: { uow: UnitOfWork; notMeTokenSecret: string | undefined; log: Logger; reporter: ErrorReporter },
  template: ContactChangeTemplate,
  changeId: string,
): Promise<ContactChangeNotice> {
  if (!isId(changeId)) return { ok: false, reason: "no_change" };
  const read = await deps.uow.run(async (r) => {
    const c = await r.recovery.contactChangeById(changeId);
    return c ? { change: c, lock: (await r.accounts.getCashoutProfile(c.userId))?.moneyOutLockedUntil ?? null } : null;
  });
  if (!read) return { ok: false, reason: "no_change" };
  const { change, lock } = read;
  // When money can leave again: the later of the change's hold and the lock already on the account, the value
  // `extendMoneyOutLock` keeps, so a longer earlier lock is never promised away. Both notices name the same time.
  const until = (lock && lock.getTime() > change.holdUntil.getTime() ? lock : change.holdUntil).toISOString();
  if (template === "recovery_complete") return { ok: true, recipients: [change.newContact], data: { until } };
  if (template === "account_frozen") return { ok: true, recipients: change.oldContacts, data: {} };
  if (!deps.notMeTokenSecret) return { ok: false, reason: "no_secret" };
  const token = notMeToken(deps.notMeTokenSecret, changeId);
  if (sha256Hex(token) !== change.notMeTokenSha256) {
    // A link that would not work: the owner could not stop the change with it. Never the token or its hash.
    deps.log.error("recovery.notice_token_mismatch", { changeId });
    deps.reporter.capture(new Error("not-me token does not match its change"), { topic: "notify.security", changeId });
    return { ok: false, reason: "token_mismatch" };
  }
  return {
    ok: true,
    recipients: change.oldContacts,
    data: {
      token,
      changedAt: change.createdAt.toISOString(),
      until,
      what: change.newContact.kind === "email" ? "email" : "phone number",
      masked: maskContact(change.newContact),
    },
  };
}

const UUID_TOKEN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** 10 or more digits, single spaces, dashes or dots between them allowed: an ID, account or phone number. */
const NUMBER_RUN = /\d(?:[\s\-.]?\d){9,}/;
/** An international phone number: `+` then digits. */
const PHONE = /\+\s*\d/;
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
/** A date: `1990-03-12`, `12/03/1990`, `12.03.90`, `12 March 1990`, `March 12, 1990`. A date of birth is personal data. */
const DATES = [
  /\b\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}\b/,
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\s*,?\\s*\\d{2,4}\\b`, "i"),
  new RegExp(`\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?\\s*,?\\s*\\d{2,4}\\b`, "i"),
];

/** Why a note was refused. Each caller words it: the ops CLI as its `--note` errors, the console as its own copy. */
export type NoteRefusal = { error: "required" | "too_long" } | { error: "pii"; kind: "number" | "date" | "email" };

/**
 * The reason for an ops or admin action, as written to `ops_audit`: trimmed, required, at most 500 characters, and
 * it must not carry personal data. Ids (UUIDs) are allowed and set aside first; then it refuses a run of 10 or more
 * digits even with spaces, dashes or dots between them (an ID, account or phone number), `+` and digits (a phone
 * number), a date (a date of birth) and an email address. Say what was checked, by ids.
 */
export function checkNote(raw: string | undefined): { note: string } | NoteRefusal {
  const note = raw?.trim();
  if (!note) return { error: "required" };
  if (note.length > 500) return { error: "too_long" };
  const rest = note.replace(UUID_TOKEN, " ");
  // For the digit runs, every run of separators counts as one, so "222 - 333 - 444 - 55" is still a run.
  const collapsed = rest.replace(/[\s\-._/]+/g, " ");
  if (NUMBER_RUN.test(collapsed) || PHONE.test(rest)) return { error: "pii", kind: "number" };
  if (DATES.some((d) => d.test(rest))) return { error: "pii", kind: "date" };
  if (/\S+@\S+\.\S+/.test(rest)) return { error: "pii", kind: "email" };
  return { note };
}
