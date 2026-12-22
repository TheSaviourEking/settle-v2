import { emailShell, type Block, type MessageOrigins, type Row } from "./email.js";
import { accountFrozenSms, addressAddedSms, codeSms, contactChangedSms, paidSms, recoveryCompleteSms, requestSms } from "./sms.js";

export * from "./email.js";

/** Template ids and the exact copy for each. Vendor-neutral: adapters send what this renders. */
export type NotifyTemplate =
  | "sign_in_code"
  | "step_up_code"
  | "payment_received"
  | "cashout_done"
  | "cashout_slow"
  | "cashout_returned"
  /** Security: a withdrawal address was added. Email and SMS. */
  | "withdraw_address_added"
  /** Someone asked this Settle user for money. Email to an email contact, SMS to a phone contact. */
  | "request_received"
  /** Limits: a Tier 2 or 3 check passed. Email only. */
  | "identity_verified"
  /** Limits: today's money-out limit was reached or a send was refused for it. Email only. */
  | "limit_reached"
  /** An identity or document check is waiting on a person. Email only. */
  | "verification_review"
  /** Security: a sign-in contact changed through recovery. Sent to each old contact, email and SMS. */
  | "contact_changed"
  /** Security: recovery finished. Email and SMS. */
  | "recovery_complete"
  /** Security: "It wasn't me" froze the account. Email and SMS. */
  | "account_frozen"
  /** An admin was invited to Settle Admin. Email only. */
  | "admin_invite";

export interface RenderedNotification {
  subject: string;
  text: string;
  html: string;
  sms: string;
}

/** The footer reason; `undefined` gives none. */
type Foot = Parameters<typeof emailShell>[0]["foot"];

/**
 * An email in today's copy: the subject as its heading, the pre-text and the lede lines, labelled rows, small print and
 * an optional button. A message that also goes by SMS adds `sms`.
 */
function email(
  origins: MessageOrigins,
  foot: Foot,
  o: { subject: string; pre: string; lines?: string[]; rows?: Row[]; button?: { label: string; url: string }; small?: string },
): RenderedNotification {
  const blocks: Block[] = [
    { kind: "heading", text: o.subject },
    ...[o.pre, ...(o.lines ?? [])].map((text): Block => ({ kind: "lede", text })),
    ...(o.rows ? [{ kind: "rows", rows: o.rows } as const] : []),
    ...(o.small ? [{ kind: "small", text: o.small } as const] : []),
    ...(o.button ? [{ kind: "button", ...o.button } as const] : []),
  ];
  return { subject: o.subject, ...emailShell({ origins, subject: o.subject, pre: o.pre, blocks, foot }), sms: "" };
}

/**
 * Limits email: the three tiers as rows, the one the person can reach next in strong. Email only. `nextAsk` is what
 * reaching it takes ("Verify your NIN and BVN", "Add an ID document"); with no `nextTier` it asks for nothing.
 */
function renderLimitReached(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const next = d("nextTier");
  const row = (n: "1" | "2" | "3", label: string): Row => (next === n ? [label, `$${d(`t${n}`)} a day`, "strong"] : [label, `$${d(`t${n}`)} a day`]);
  const idNames = d("idNames") || "ID";
  // A notice rendered from data without `nextAsk` asks for the Tier 2 IDs, as it did before.
  const ask = d("nextAsk") || `Verify your ${idNames}`;
  const small =
    next === "3"
      ? "It takes a few minutes: your address, a photo of your ID document and a selfie. A person checks it, most within an hour."
      : "It takes about two minutes. We check your numbers against your name and keep only the numbers, encrypted.";
  return email(origins, "limits", {
    subject: "You've reached today's limit",
    pre: next ? `Your money is safe. ${ask} to raise it to $${d(`t${next}`)} a day.` : "Your money is safe. The limit resets at midnight, Lagos time.",
    lines: [
      `You've moved $${d("moved")} today, the most Tier ${d("tier")} allows. Your balance of $${d("balance")} is safe, and the limit resets at midnight, Lagos time.`,
      "Getting paid isn't affected. People can keep paying your link, and the money lands in your balance as usual.",
    ],
    rows: [row("1", "Tier 1, bank name verified"), row("2", `Tier 2, ${idNames}`), row("3", "Tier 3, ID document")],
    ...(next ? { button: { label: "Raise my limit", url: d("verifyUrl") }, small } : {}),
  });
}

function renderIdentityVerified(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const idName = d("idName") || "ID";
  const rows: Row[] = [
    ["Verified", d("verifiedAt") ? `${lagosTime(d("verifiedAt"))}, Lagos time` : ""],
    ["Daily limit", `$${d("dailyUsd")}`, "strong"],
    ...(d("nextDailyUsd") ? ([["Next", `Add an ID document for $${d("nextDailyUsd")} a day`]] as Row[]) : []),
  ];
  return email(origins, "security", {
    subject: `You're verified. Your limit is now $${d("dailyUsd")} a day`,
    pre: `Your ${idName} matched your name. Tier ${d("tier")} starts now.`,
    lines: [`Your ${idName} matched the name on your bank account, so payers now see Identity verified on your link.`],
    rows,
    ...(d("url") ? { button: { label: "Open Settle", url: d("url") } } : {}),
  });
}

/**
 * `refused: "true"` is the variant for a check that did not pass (a document refused, or a check a person rejected),
 * one per `refusedKind`: `document` (also a refusal queued before the kind existed), `id` (an ID held by the person
 * screen) and `id_pair` (two IDs whose records did not agree). Only the document variant talks about photos, and the
 * `id` variant never says why. `id_pair` names the IDs from `ninLabel` and `bvnLabel`: the country config's ID labels
 * ("NIN", "BVN"), never a person's name (the BVN record in a rejected pair is someone else's). Without them it names
 * neither.
 */
function renderVerificationReview(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const kept = "so your limits stay as they were. Your balance is safe, and getting paid works as normal.";
  if (data["refused"] === "true") {
    const kind = data["refusedKind"];
    const subject = "We couldn't verify your details";
    const pre = "Your money is safe and your limits are unchanged.";
    if (kind === "id") {
      return email(origins, "security", { subject, pre, lines: [`We couldn't verify your details, ${kept}`, "If you think this is wrong, email support@settleme.cash and a person will look at it again."] });
    }
    if (kind === "id_pair") {
      const nin = data["ninLabel"]?.trim();
      const bvn = data["bvnLabel"]?.trim();
      const lines =
        nin && bvn
          ? [`We couldn't confirm that your ${bvn} belongs to the person on your ${nin}, ${kept}`, `If your ${bvn} and ${nin} records differ, email support@settleme.cash.`]
          : [`We couldn't confirm that your two IDs belong to the same person, ${kept}`, "If your ID records differ, email support@settleme.cash."];
      return email(origins, "security", { subject, pre, lines });
    }
    return email(origins, "security", {
      subject,
      pre,
      lines: [`The photos of your ID document didn't pass the check, ${kept}`, "You can try again from Settings, Limits. Take each photo in good light, with the whole ID document in view."],
    });
  }
  // The D4 in-review words: a screen review, a partial BVN match or a document with a person.
  return email(origins, "security", {
    subject: "We're checking your details",
    pre: "Your money is safe. We need a little longer to check. We'll email you within a day.",
    lines: ["Your limits stay as they are until the check is done. Getting paid works as normal, and you don't need to do anything."],
  });
}

/**
 * The recovery hold notice, sent to each old contact. Copy from the `recover.held` design; `token` is derived by the handler.
 * `token` goes into the URL as it is, unescaped: it is base64url by construction (D13, `notMeToken`), so it holds only
 * `A-Z a-z 0-9 - _` and needs no encoding. Anything else passed here would have to be encoded first.
 */
function renderContactChanged(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const url = `${origins.app}/not-me?t=${d("token")}`;
  const when = lagosTime(d("changedAt"));
  const until = lagosTime(d("until"));
  const what = d("what") || "sign-in contact";
  const mail = email(origins, "security", {
    subject: "Your Settle sign-in details changed",
    pre: `The ${what} on your account was changed at ${when}.`,
    lines: [
      `The ${what} on your Settle account was changed at ${when}, through account recovery${d("masked") ? `, to ${d("masked")}` : ""}.`,
      `To keep your money safe, cash-outs and sends are paused until ${until}. Getting paid works as normal.`,
      "If this was you, there's nothing to do. If it wasn't, stop it now. Nothing can leave your account before then.",
    ],
    button: { label: "It wasn't me", url },
  });
  return { ...mail, sms: contactChangedSms(when, until, url) };
}

/** Sent to the new contact when a recovery completes. `until` (ISO) is when money can leave again; without it, "a day". */
function renderRecoveryComplete(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const until = lagosTime(data["until"] ?? "");
  const unlock = until ? `Cash-outs and sends unlock at ${until}` : "Cash-outs and sends unlock a day after the change";
  const mail = email(origins, "security", {
    subject: "You're back in your Settle account",
    pre: `Your money is safe. ${unlock}${until ? ", Lagos time" : ""}.`,
    lines: [
      "Account recovery is finished, and your sign-in codes come here now.",
      "When sign-in details change, money waits a day, so a change that isn't the owner's can be stopped. Getting paid works as normal.",
      "We told the email and phone that were on your account before the change.",
    ],
  });
  return { ...mail, sms: recoveryCompleteSms(unlock) };
}

/** Sent to the contacts a not-me press put back: the person who pressed it. */
function renderAccountFrozen(origins: MessageOrigins): RenderedNotification {
  const mail = email(origins, "security", {
    subject: "We stopped the change to your Settle account",
    pre: "Your money is safe. It can't leave your account while we check, and you can still sign in.",
    lines: [
      "You told us the recent change to your sign-in details wasn't you. We put your old sign-in details back and signed out every device.",
      "Money can't leave your account while we check. You can still sign in, your balance is safe, and getting paid works as normal.",
      "We'll email you when money can leave again. If you need us sooner, email support@settleme.cash.",
    ],
  });
  return { ...mail, sms: accountFrozenSms };
}

/** Sent to a new admin: who invited them, the role, and the one-time link to create a passkey (48 hours). Email only. */
function renderAdminInvite(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const subject = "You're invited to Settle Admin";
  // The link signs someone in, so it is only behind the button: an inbox or lock screen previews the words.
  return email(origins, undefined, {
    subject,
    pre: `${d("inviter")} invited you to Settle Admin as ${d("role")}.`,
    lines: ["Create your passkey within 48 hours. If you weren't expecting this, you can ignore this email."],
    button: { label: "Create your passkey", url: d("link") },
  });
}

function renderCashout(template: "cashout_done" | "cashout_slow" | "cashout_returned", data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const where = `${d("bank")} ···${d("last4")}`;
  if (template === "cashout_done") {
    const seconds = `${d("seconds")} ${d("seconds") === "1" ? "second" : "seconds"}`;
    return email(origins, "money", {
      subject: `₦${d("ngnOut")} is in your ${d("bank")} account`,
      pre: `Arrived in ${seconds} at ${where}. You sent $${d("amount")}.`,
      lines: [`It arrived in ${seconds}.`],
      rows: [
        ["You sent", `$${d("amount")}`],
        ["Rate", `$1 = ₦${d("rate")}`],
        [`Fee, ${d("feePercent")}% set by Settle`, `₦${d("fee")}`],
        ["You got", `₦${d("got")}`],
      ],
    });
  }
  if (template === "cashout_slow") {
    return email(origins, "money", {
      subject: "Your cash-out is taking a little longer",
      pre: `₦${d("ngnNet")} to ${where} is on its way. Your money is safe either way.`,
      lines: ["Most cash-outs land in seconds. This one is waiting for the bank to confirm, which can take up to 25 minutes."],
      rows: [
        ["Where your money is", "Held for this transfer"],
        ["If the bank says no", "Back in your balance, in full"],
      ],
      small: "Either way nothing is lost. We'll email you the moment it lands, or the moment it's back. You don't need to do anything.",
    });
  }
  return email(origins, "money", {
    subject: `$${d("amount")} is back in your balance`,
    pre: `Your cash-out to ${where} didn't go through. Nothing is lost.`,
    lines: ["Nothing left your account and nothing is lost."],
    small: "You can try again now. Most retries arrive within a minute. If this one doesn't, we'll look into it and message you. You don't need to contact us.",
    button: { label: "Try again", url: d("retryUrl") },
  });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** An instant as Lagos reads it (UTC+1, no daylight saving): "10:05 on 21 Nov 2026". Empty for a bad input. */
export function lagosTime(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const d = new Date(t + 3_600_000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm} on ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()] ?? ""} ${d.getUTCFullYear()}`;
}

/**
 * The security notice for a new withdrawal address. Names it by its label and a shortened address only
 * (`0x12…ab34`): the full address is never in a message. Sent by email and SMS.
 */
function renderWithdrawAddressAdded(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const label = data["label"]?.trim() ?? "";
  const address = data["address"] ?? "";
  const named = label ? `${label} ${address}` : address;
  const subject = "A new address was added to your Settle account";
  const when = `It can receive money from you from ${lagosTime(data["usableFrom"] ?? "")}, Lagos time.`;
  const act = "If this wasn't you, remove it in Settings now. Nothing can be sent to it before then.";
  const mail = email(origins, "security", { subject, pre: named, lines: [when, act], rows: [...(label ? [["Name", label] as Row] : []), ["Address", address]] });
  return { ...mail, sms: addressAddedSms(subject, named, when, act) };
}

/**
 * The request notice: subject "<requester> requested $<amount>" plus " for <note>" when there is one, pre
 * "Tap to review and pay.", linking to the Requests page. `requester` is a display name only: no contact detail ever
 * goes in this message. `amount` is bare ("50.00").
 */
function renderRequestReceived(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const note = data["note"]?.trim();
  const requester = data["requester"]?.trim() || "Someone";
  const subject = `${requester} requested $${data["amount"] ?? ""}${note ? ` for ${note}` : ""}`;
  const pre = "Tap to review and pay.";
  const url = data["url"] ?? "";
  const mail = email(origins, undefined, { subject, pre, button: { label: "Review request", url } });
  return { ...mail, sms: requestSms(subject, pre, url) };
}

export function renderNotification(template: NotifyTemplate, data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  // A step-up code reads exactly like a sign-in code: it is the same kind of message to the person.
  if (template === "sign_in_code" || template === "step_up_code") {
    const code = data["code"] ?? "";
    const spaced = code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
    const pre = "It expires in 10 minutes. If you didn't ask for it, you can ignore this email.";
    return { ...email(origins, "account", { subject: `Your Settle code is ${spaced}`, pre }), sms: codeSms(code) };
  }
  if (template === "cashout_done" || template === "cashout_slow" || template === "cashout_returned") return renderCashout(template, data, origins);
  if (template === "withdraw_address_added") return renderWithdrawAddressAdded(data, origins);
  if (template === "request_received") return renderRequestReceived(data, origins);
  if (template === "limit_reached") return renderLimitReached(data, origins);
  if (template === "identity_verified") return renderIdentityVerified(data, origins);
  if (template === "verification_review") return renderVerificationReview(data, origins);
  if (template === "contact_changed") return renderContactChanged(data, origins);
  if (template === "recovery_complete") return renderRecoveryComplete(data, origins);
  if (template === "account_frozen") return renderAccountFrozen(origins);
  if (template === "admin_invite") return renderAdminInvite(data, origins);
  const payer = data["payer"]?.trim() || "Someone";
  const amount = data["amount"] ?? "";
  const serial = data["serial"];
  if (data["via"] === "send") {
    // The comms "Received money": money from another Settle user.
    const note = data["note"]?.trim();
    const pre = note ? `For ${note}. It's in your balance now.` : "It's in your balance now.";
    const sent = email(origins, "money", { subject: `${payer} sent you ${amount}`, pre, lines: serial ? [`Receipt ${serial}.`] : [] });
    return { ...sent, sms: paidSms(sent.subject, pre) };
  }
  const subject = `${payer} paid you ${amount}`;
  const line = serial ? `It's in your balance now. Receipt ${serial}.` : "It's in your balance now.";
  return { ...email(origins, "money", { subject, pre: line }), sms: paidSms(subject, line) };
}
