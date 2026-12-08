import { formatUsd, parseUsd, usd, type FeatureFlags, type NotifyTemplate } from "@settle/contracts";
import { lagosDayStart, tiersOpenAbove, userAvailable } from "@settle/domain";
import type { CheckKind, Clock, ContactRef, UnitOfWork } from "@settle/ports";
import { createHmac } from "node:crypto";
import { isId } from "../links/links.js";
import { moneyOutToday } from "../payouts/options.js";
import { DOCUMENT_NAME, ID_NAMES, ID_NAMES_JOINED } from "./country.js";

/** The worker topic for limits and verification mail (email only, to the person's current email). */
export const NOTIFY_COMPLIANCE = "notify.compliance";

/** What goes in the outbox for `notify.compliance`: ids and non-personal facts only, never a number or a name. */
export type CompliancePayload =
  /** A Tier 2 (bvn, nin) or Tier 3 (document) check raised the tier. Keyed `identity_verified:{checkId}`. */
  | { template: "identity_verified"; userId: string; checkId: string; kind: CheckKind; tier: 2 | 3; verifiedAt: string }
  /**
   * A check is waiting on a person, keyed `verification_review:{checkId}`; or, with `refused`, it did not pass,
   * keyed `verification_review:{checkId}:refused`.
   */
  | { template: "verification_review"; userId: string; checkId: string; refused?: true }
  /** The money-out limit of the Lagos day `day` (`YYYY-MM-DD`) was reached. Once per user and day (D17). */
  | { template: "limit_reached"; userId: string; day: string };

export type ComplianceNotice =
  | { send: true; to: string; template: CompliancePayload["template"]; data: Record<string, string> }
  /** Nothing to send: no such user, no email contact (this mail is email only), or a limit notice for a day that has ended. */
  | { send: false; reason: "no_user" | "no_email" | "moved_on" };

/** The Lagos calendar day of `now` (UTC+1, no daylight saving), as `YYYY-MM-DD`. */
export const lagosDay = (now: Date): string => new Date(lagosDayStart(now).getTime() + 3_600_000).toISOString().slice(0, 10);

/** Symbols are part of the copy: amounts go in bare ("1,648.50"). */
const bare = (formatted: string): string => formatted.replace(/^\$/, "");
/** A configured limit as copy shows it: "2000.00" as "2,000". */
const limitText = (decimal: string): string => bare(formatUsd(parseUsd(decimal))).replace(/\.00$/, "");

/** The tier the person could verify for next, if it is switched on: "" when there is none. */
function nextTierOf(tier: number, flags: FeatureFlags): "" | "2" | "3" {
  const next = tiersOpenAbove(tier, flags)[0];
  return next === undefined ? "" : next === 2 ? "2" : "3";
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
    const send = (data: Record<string, string>): ComplianceNotice => ({ send: true, to: email.value, template: p.template, data });
    if (p.template === "verification_review") return send(p.refused ? { refused: "true" } : {});
    const tiers = (await r.config.effective("limit_tiers", now)).value.tiers;
    const flags = (await r.config.effective("feature_flags", now)).value;
    if (p.template === "identity_verified") {
      const next = nextTierOf(p.tier, flags);
      return send({
        tier: String(p.tier),
        dailyUsd: limitText(tiers[String(p.tier) as "2" | "3"].dailyUsd),
        nextDailyUsd: next ? limitText(tiers[next].dailyUsd) : "",
        idName: p.kind === "document" ? DOCUMENT_NAME : ID_NAMES[p.kind],
        verifiedAt: p.verifiedAt,
        url: deps.webOrigin,
      });
    }
    return send({
      moved: bare(formatUsd(await moneyOutToday(r, p.userId, now))),
      balance: bare(formatUsd(usd(await r.ledger.balance(userAvailable(p.userId))))),
      tier: String(profile.tier),
      t1: limitText(tiers["1"].dailyUsd),
      t2: limitText(tiers["2"].dailyUsd),
      t3: limitText(tiers["3"].dailyUsd),
      nextTier: nextTierOf(profile.tier, flags),
      idNames: ID_NAMES_JOINED,
      verifyUrl: `${deps.webOrigin}/settings/verify`,
    });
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
  | { ok: false; reason: "no_change" | "no_secret" };

/**
 * Who a recovery notice goes to and what it says. Recipients come from the change's own snapshot, never the
 * account's current contacts (after a recovery those are the new one only; pre-flight C3, C4):
 * `contact_changed` and `account_frozen` go to the contacts the change replaced, `recovery_complete` to the new
 * contact. `contact_changed` carries the not-me token, so without the secret it is not built at all.
 */
export async function contactChangeNotice(
  deps: { uow: UnitOfWork; notMeTokenSecret: string | undefined },
  template: ContactChangeTemplate,
  changeId: string,
): Promise<ContactChangeNotice> {
  if (!isId(changeId)) return { ok: false, reason: "no_change" };
  const change = await deps.uow.run((r) => r.recovery.contactChangeById(changeId));
  if (!change) return { ok: false, reason: "no_change" };
  if (template === "recovery_complete") return { ok: true, recipients: [change.newContact], data: {} };
  if (template === "account_frozen") return { ok: true, recipients: change.oldContacts, data: {} };
  if (!deps.notMeTokenSecret) return { ok: false, reason: "no_secret" };
  return {
    ok: true,
    recipients: change.oldContacts,
    data: {
      token: notMeToken(deps.notMeTokenSecret, changeId),
      changedAt: change.createdAt.toISOString(),
      until: change.holdUntil.toISOString(),
      what: change.newContact.kind === "email" ? "email" : "phone number",
      masked: maskContact(change.newContact),
    },
  };
}
