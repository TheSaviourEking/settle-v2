/**
 * The words and block order of every email, from the comms design. Each also says what, if anything, goes by SMS:
 * codes and security notices only. An empty `sms` means the template never goes by SMS.
 */
import { arrivedIn } from "./duration.js";
import { emailShell, type Block, type MessageOrigins, type Row } from "./email.js";
import { accountFrozenSms, accountUnfrozenSms, addressAddedSms, codeSms, contactChangedSms, recoveryCompleteSms } from "./sms.js";

/** Template ids and the exact copy for each. Vendor-neutral: adapters send what this renders. */
export type NotifyTemplate =
  | "sign_in_code"
  | "step_up_code"
  /** Money arrived. Email only: it holds an amount. */
  | "payment_received"
  | "cashout_done"
  | "cashout_slow"
  | "cashout_returned"
  /** Security: a withdrawal address was added. Email and SMS. */
  | "withdraw_address_added"
  /** Someone asked this Settle user for money. Email only: it holds an amount. */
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
  /** Security: an unfreeze; money can leave again. Email, else SMS. */
  | "account_unfrozen"
  /** An admin was invited to Settle Admin. Email only. */
  | "admin_invite"
  /** Security: the account was opened on a device it had not used. Email only. */
  | "new_sign_in"
  /** Sign-up finished. Email only. */
  | "welcome"
  /** A send to another Settle user arrived: the sender's copy. Email only. */
  | "payment_sent"
  /** Last month's money in and out, on the 1st. Email only. */
  | "monthly_statement";

export interface RenderedNotification {
  subject: string;
  text: string;
  html: string;
  sms: string;
}

/** The footer reason; `undefined` gives none. */
type Foot = Parameters<typeof emailShell>[0]["foot"];

/** An email from its blocks. A code or security notice also sets `sms`. */
function email(origins: MessageOrigins, foot: Foot, o: { subject: string; pre: string; blocks: Block[] }): RenderedNotification {
  return { subject: o.subject, ...emailShell({ origins, subject: o.subject, pre: o.pre, blocks: o.blocks, foot }), sms: "" };
}

const eyebrow = (text: string): Block => ({ kind: "eyebrow", text });
const heading = (text: string): Block => ({ kind: "heading", text });
const lede = (text: string): Block => ({ kind: "lede", text });
const small = (text: string): Block => ({ kind: "small", text });
const panel = (text: string): Block => ({ kind: "panel", text });
const button = (label: string, url: string): Block => ({ kind: "button", label, url });
/** `value` is bare ("400.00"). */
const figure = (symbol: "$" | "₦", value: string, size: 56 | 64 = 64): Block => ({ kind: "figure", symbol, value, size });

/** Rows whose value is missing are left out, never shown empty. */
const rows = (list: Row[]): Block => ({ kind: "rows", rows: list.filter(([, value]) => value !== "") });

/** "18:02 on 16 Nov 2026, Lagos time", or empty without a time. */
const stamp = (iso: string): string => (lagosTime(iso) ? `${lagosTime(iso)}, Lagos time` : "");
/** The Lagos time of day alone, for a step: "18:02". */
const clock = (iso: string): string => lagosTime(iso).slice(0, 5);


/**
 * Limits email: the three tiers as rows, the one the person can reach next in strong. Email only. `nextAsk` is what
 * reaching it takes ("Verify your NIN and BVN", "Add an ID document"); with no `nextTier` it asks for nothing.
 * `under: "true"` is the variant for something refused while today's limit was not yet reached: it says it would go
 * over, with what has been moved, and never the refused amount. Data without it reads as the limit reached.
 * `released: "true"`: reached, but some of it has come back since, so no figure is shown as today's.
 */
function renderLimitReached(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const next = d("nextTier");
  const row = (n: "1" | "2" | "3", label: string): Row => [label, `$${d(`t${n}`)} a day`, next === n ? "strong" : undefined, "whole"];
  const idNames = d("idNames") || "ID";
  // A notice rendered from data without `nextAsk` asks for the Tier 2 IDs, as it did before.
  const ask = d("nextAsk") || `Verify your ${idNames}`;
  const after =
    next === "3"
      ? "It takes a few minutes: your address, a photo of your ID document and a selfie. A person checks it, most within an hour."
      : "It takes about two minutes. We check your numbers against your name and keep only the numbers, encrypted.";
  const under = d("under") === "true";
  const daily = d(`t${d("tier")}`);
  const soFar = d("moved") === "0.00" ? `You haven't moved any money today, and your limit is $${daily} a day.` : `You've moved $${d("moved")} of your $${daily} today.`;
  const safe = `Your balance of $${d("balance")} is safe, and the limit resets at midnight, Lagos time.`;
  const raise = next ? `${ask} to raise it to $${d(`t${next}`)} a day.` : "";
  const subject = under ? "That would go over today's limit" : "You've reached today's limit";
  return email(origins, "limits", {
    subject,
    pre: `${under ? soFar : "Your money is safe."} ${raise || "The limit resets at midnight, Lagos time."}`,
    blocks: [
      // Below the limit there is no figure: a large "moved today" would read as the limit, or as "$0.00".
      ...(under
        ? [heading(`${subject}.`), lede(`${soFar} ${safe}`)]
        : d("released") === "true"
          ? [heading(`${subject}.`), lede(`You reached today's limit earlier. ${safe}`)]
          : [eyebrow("You've moved"), figure("$", d("moved")), lede(`today, the most Tier ${d("tier")} allows. ${safe}`)]),
      small("Getting paid isn't affected. People can keep paying your link, and the money lands in your balance as usual."),
      rows([row("1", "Tier 1, bank name verified"), row("2", `Tier 2, ${idNames}`), row("3", "Tier 3, ID document")]),
      ...(next ? [button("Raise my limit", d("verifyUrl")), small(after)] : []),
    ],
  });
}

function renderIdentityVerified(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const idName = d("idName") || "ID";
  return email(origins, "security", {
    subject: `You're verified. Your limit is now $${d("dailyUsd")} a day`,
    pre: `Your ${idName} matched your name. Tier ${d("tier")} starts now.`,
    blocks: [
      ...(d("username") ? [{ kind: "mark", seed: d("username"), size: 72 } as const] : []),
      eyebrow(`Tier ${d("tier")}. You can now move up to`),
      figure("$", d("dailyUsd")),
      lede(`a day. Your ${idName} matched the name on your bank account, so payers now see Identity verified on your link.`),
      rows([
        ["Verified", stamp(d("verifiedAt")), undefined, "whole"],
        ["Daily limit", `$${d("dailyUsd")}`, "strong", "whole"],
        ["Next", d("nextDailyUsd") ? `Add an ID document for $${d("nextDailyUsd")} a day` : "", undefined, "whole"],
      ]),
      ...(d("url") ? [button("Open Settle", d("url"))] : []),
    ],
  });
}

/**
 * What a refused check says, in the refusal email and on the Limits page (which shows it to someone with no email).
 * `id_pair` names the two IDs by their config labels only, never a person's name; without the labels it names neither.
 * `onLimits` is the Limits page itself, where "try again" is here and not in Settings.
 */
export function verificationRefusalWords(
  kind: "document" | "id" | "id_pair",
  labels: { ninLabel?: string | undefined; bvnLabel?: string | undefined } = {},
  onLimits = false,
): { title: string; first: string; then: string } {
  const title = "We couldn't verify your details";
  const kept = "so your limits stay as they were. Your balance is safe, and getting paid works as normal.";
  if (kind === "id") return { title, first: `We couldn't verify your details, ${kept}`, then: "If you think this is wrong, email support@settleme.cash and a person will look at it again." };
  if (kind === "id_pair") {
    const nin = labels.ninLabel?.trim();
    const bvn = labels.bvnLabel?.trim();
    return nin && bvn
      ? { title, first: `We couldn't confirm that your ${bvn} belongs to the person on your ${nin}, ${kept}`, then: `If your ${bvn} and ${nin} records differ, email support@settleme.cash.` }
      : { title, first: `We couldn't confirm that your two IDs belong to the same person, ${kept}`, then: "If your ID records differ, email support@settleme.cash." };
  }
  return {
    title,
    first: `The photos of your ID document didn't pass the check, ${kept}`,
    then: `You can try again ${onLimits ? "from this page" : "from Settings, Limits"}. Take each photo in good light, with the whole ID document in view.`,
  };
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
  if (data["refused"] === "true") {
    const kind = data["refusedKind"];
    const words = verificationRefusalWords(kind === "id" || kind === "id_pair" ? kind : "document", data);
    const subject = words.title;
    return email(origins, "security", { subject, pre: "Your money is safe and your limits are unchanged.", blocks: [heading(`${subject}.`), lede(words.first), small(words.then)] });
  }
  // The D4 in-review words: a screen review, a partial BVN match or a document with a person.
  return email(origins, "security", {
    subject: "We're checking your details",
    pre: "Your money is safe. We need a little longer to check. We'll email you within a day.",
    blocks: [
      heading("We're checking your details."),
      lede("We need a little longer to check. We'll email you within a day."),
      panel("Your money is safe. Your limits stay as they are until the check is done. Getting paid works as normal, and you don't need to do anything."),
    ],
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
  const mail = email(origins, "previousContact", {
    subject: "Your Settle sign-in details changed",
    pre: `The ${what} on your account was changed at ${when}.`,
    blocks: [
      heading("Your Settle sign-in details changed."),
      lede(`The ${what} on your Settle account was changed at ${when}, through account recovery${d("masked") ? `, to ${d("masked")}` : ""}.`),
      panel(`To keep your money safe, cash-outs and sends are paused until ${until}. Getting paid works as normal.`),
      lede("If this was you, there's nothing to do. If it wasn't, stop it now. Nothing can leave your account before then."),
      button("It wasn't me", url),
    ],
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
    blocks: [
      heading("You're back in your Settle account."),
      panel(`Your money is safe. ${unlock}${until ? ", Lagos time" : ""}.`),
      lede("Account recovery is finished, and your sign-in codes come here now."),
      lede("When sign-in details change, money waits a day, so a change that isn't the owner's can be stopped. Getting paid works as normal."),
      small("We told the email and phone that were on your account before the change."),
    ],
  });
  return { ...mail, sms: recoveryCompleteSms(unlock) };
}

/** Sent to the contacts a not-me press put back: the person who pressed it. */
function renderAccountFrozen(origins: MessageOrigins): RenderedNotification {
  const mail = email(origins, "security", {
    subject: "We stopped the change to your Settle account",
    pre: "Your money is safe. It can't leave your account while we check, and you can still sign in.",
    blocks: [
      heading("We stopped the change to your Settle account."),
      lede("You told us the recent change to your sign-in details wasn't you. We put your old sign-in details back and signed out every device."),
      panel("Money can't leave your account while we check. You can still sign in, your balance is safe, and getting paid works as normal."),
      lede("We'll email you when money can leave again. If you need us sooner, email support@settleme.cash."),
    ],
  });
  return { ...mail, sms: accountFrozenSms };
}

/** Sent when an unfreeze leaves nothing holding money. No reason, case or staff name. */
function renderAccountUnfrozen(origins: MessageOrigins): RenderedNotification {
  const subject = "Money can leave your account again";
  const body = "We've finished checking your account. You can cash out, send and withdraw again.";
  const mail = email(origins, "security", { subject, pre: body, blocks: [heading(`${subject}.`), lede(body)] });
  return { ...mail, sms: accountUnfrozenSms };
}

/**
 * A sign-in on a device the account had not used before. Copy from the comms design's `device` email, with the device
 * and time only, never a place (D7). The device's name is from our own list (`describeDevice`), never what the browser
 * said. `token` is derived by the handler, base64url, and signs that device out when its button's page is pressed.
 */
function renderNewSignIn(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const device = d("device") || "a new device";
  return email(origins, "security", {
    subject: `New sign-in to Settle on ${device}`,
    pre: `At ${stamp(d("at"))}. If this wasn't you, sign it out.`,
    blocks: [
      heading("Your account was opened on a new device."),
      // "a new device" says nothing the heading has not: the row is left out.
      rows([
        ["Device", device === "a new device" ? "" : device],
        ["When", stamp(d("at")), undefined, "whole"],
      ]),
      lede("If this was you, there's nothing to do."),
      lede("If it wasn't, sign that device out now. Money can't leave without a fresh code."),
      button("It wasn't me", `${origins.app}/not-me/device?t=${d("token")}`),
    ],
  });
}

/** Sent to a new admin: who invited them, the role, and the one-time link to create a passkey (48 hours). Email only. */
function renderAdminInvite(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const subject = "You're invited to Settle Admin";
  // The link signs someone in, so it is only behind the button: an inbox or lock screen previews the words.
  const pre = `${d("inviter")} invited you to Settle Admin as ${d("role")}.`;
  return email(origins, undefined, {
    subject,
    pre,
    blocks: [heading(subject), lede(pre), lede("Create your passkey within 48 hours. If you weren't expecting this, you can ignore this email."), button("Create your passkey", d("link"))],
  });
}

/** A cash-out has no public receipt (receipts are for money received), so its emails link to Activity. */
function renderCashout(template: "cashout_done" | "cashout_slow" | "cashout_returned", data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const where = `${d("bank")} ···${d("last4")}`;
  const activity = `${origins.app}/activity`;
  const started: Row[] = clock(d("startedAt")) ? [[clock(d("startedAt")), "Cash-out started"]] : [];
  if (template === "cashout_done") {
    const took = arrivedIn(d("seconds"));
    return email(origins, "money", {
      subject: `₦${d("ngnOut")} is in your ${d("bank")} account`,
      pre: `${took ? `Arrived in ${took}` : "It arrived"} at ${where}. You sent $${d("amount")}.`,
      blocks: [
        eyebrow(`Cashed out to ${where}`),
        figure("₦", d("ngnOut"), 56),
        lede(took ? `It arrived in ${took}.` : "It arrived."),
        rows([
          ["You sent", `$${d("amount")}`, undefined, "whole"],
          ["Rate", `$1 = ₦${d("rate")}`, undefined, "whole"],
          [`Fee, ${d("feePercent")}% set by Settle`, `₦${d("fee")}`, undefined, "whole"],
          ["You got", `₦${d("got")}`, "strong", "whole"],
          ["Arrived", stamp(d("arrivedAt")), undefined, "whole"],
        ]),
        ...(d("serial") ? [{ kind: "seal", serial: d("serial"), size: 64, label: "Reference" } as const] : []),
        button("Open Activity", activity),
      ],
    });
  }
  if (template === "cashout_slow") {
    return email(origins, "money", {
      subject: "Your cash-out is taking a little longer",
      pre: `₦${d("ngnNet")} to ${where} is on its way. Your money is safe either way.`,
      blocks: [
        eyebrow(`On its way to ${where}`),
        figure("₦", d("ngnNet"), 56),
        lede("Most cash-outs land in seconds. This one is waiting for the bank to confirm, which can take up to 25 minutes."),
        { kind: "steps", rows: [...started, ["now", `Waiting for ${d("bank")} to confirm`, "strong"]] },
        rows([
          ["Where your money is", "Held for this transfer", undefined, "whole"],
          ["If the bank says no", "Back in your balance, in full", undefined, "whole"],
        ]),
        small("Either way nothing is lost. We'll email you the moment it lands, or the moment it's back. You don't need to do anything."),
        { kind: "link", label: "See the status", url: activity },
      ],
    });
  }
  const returned: Row[] = clock(d("returnedAt")) ? [[clock(d("returnedAt")), `Returned to your balance, $${d("amount")}`, "strong"]] : [];
  return email(origins, "money", {
    subject: `$${d("amount")} is back in your balance`,
    pre: `Your cash-out to ${where} didn't go through. Nothing is lost.`,
    blocks: [
      { kind: "eyebrow", text: `Your cash-out to ${where} didn't go through.`, tone: "warn" },
      figure("$", d("amount")),
      heading("is back in your balance."),
      lede("Nothing left your account and nothing is lost."),
      { kind: "steps", rows: [...started, ...returned] },
      small("You can try again now. Most retries arrive within a minute. If this one doesn't, we'll look into it and message you. You don't need to contact us."),
      button("Try again", d("retryUrl")),
    ],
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
 * The security notice for a new withdrawal address, by email and SMS. It names a shortened address only
 * (`0x12…ab34`): the full address is never in a message. The email adds the label; the SMS holds no user text.
 */
function renderWithdrawAddressAdded(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const label = data["label"]?.trim() ?? "";
  const address = data["address"] ?? "";
  const subject = "A new address was added to your Settle account";
  const when = `It can receive money from you from ${lagosTime(data["usableFrom"] ?? "")}, Lagos time.`;
  const act = "If this wasn't you, remove it in Settings now. Nothing can be sent to it before then.";
  // The label is whatever the holder of the account typed, so it is never where a lock screen or an inbox list shows it.
  const named = `Address ${address}.`;
  const mail = email(origins, "security", { subject, pre: `${named} ${when}`, blocks: [heading(subject), lede(named), lede(when), lede(act), rows([["Name", label], ["Address", address, undefined, "whole"]])] });
  return { ...mail, sms: addressAddedSms(subject, address, when, act) };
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
  return email(origins, "requests", { subject, pre, blocks: [heading(subject), lede(pre), button("Review request", url)] });
}

function renderWelcome(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const username = data["username"] ?? "";
  const host = origins.site.replace(/^https?:\/\//, "");
  const name = data["name"]?.trim();
  return email(origins, "created", {
    subject: `Your link is ready: ${host}/${username}`,
    pre: "Anyone, anywhere can pay you with it. Money lands as dollars, and you can cash out in seconds.",
    blocks: [
      { kind: "mark", seed: username, size: 72 },
      heading(name ? `Welcome, ${name}. Your link is ready.` : "Welcome. Your link is ready."),
      { kind: "address", host, path: username },
      lede("Anyone, anywhere can pay you with it. The money lands in your balance as dollars, and you can cash out to your bank whenever you like. Most cash-outs arrive in seconds."),
      {
        kind: "steps",
        rows: [
          ["1", "Put your link in your bio, invoices and chats."],
          ["2", "Someone pays it. You get a notification and a receipt."],
          ["3", "Keep it in dollars, or cash out to your bank."],
        ],
      },
      button("Share my link", `${origins.app}/share`),
      small("That circle is your Mark. It's drawn from your username, so it's yours alone, and it appears beside your name wherever you get paid."),
    ],
  });
}

/**
 * Money in: a payer's payment, or `via: send` from another Settle user. The receipt's Mark and button are there only
 * with a `serial`.
 */
function renderPaymentReceived(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const payer = d("payer").trim() || "Someone";
  const amount = d("amount");
  const serial = d("serial");
  const note = d("note").trim();
  const send = d("via") === "send";
  const receipt = serial ? `${origins.site}/r/${serial}` : "";
  const value = figure("$", amount.replace(/^\$/, ""));
  const about = lede(note ? `for ${note}` : "It's in your balance now.");
  const view: Block[] = receipt ? [button("View receipt", receipt)] : [];
  const subject = `${payer} ${send ? "sent" : "paid"} you ${amount}`;
  const inBalance = note ? `For ${note}. It's in your balance now.` : "It's in your balance now.";
  const pre = !send && serial ? `${inBalance} Receipt ${serial}.` : inBalance;
  const from = d("from");
  return email(origins, "money", {
    subject,
    pre,
    blocks: send
      ? [
          from ? { kind: "mark", seed: from, size: 44, beside: { name: payer, line: `@${from} sent you` } } : eyebrow(`${payer} sent you`),
          value,
          about,
          rows([
            ["Arrived", stamp(d("paidAt")), undefined, "whole"],
            ["Receipt", serial, undefined, "whole"],
          ]),
          ...view,
        ]
      : [
          eyebrow(`${payer} paid you`),
          value,
          about,
          ...(serial
            ? [
                {
                  kind: "seal",
                  serial,
                  size: 88,
                  why: d("payer").trim()
                    ? "Their copy shows this exact mark. That's how you both know it's the same payment."
                    : "This mark is drawn from the receipt number, so it can't be moved onto another payment.",
                } as const,
              ]
            : []),
          rows([
            ["From", payer],
            ["Note", note],
            ["Paid", stamp(d("paidAt")), undefined, "whole"],
          ]),
          ...view,
        ],
  });
}

/**
 * The sender's copy of a send that arrived. `amount`, `fee` and `total` are bare; `fee` is empty when the send cost
 * nothing. `receipt` says there is a public receipt under `serial` to link to; `instant` that it landed at once.
 */
function renderPaymentSent(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const recipient = d("recipient").trim() || "Someone";
  const note = d("note").trim();
  const fee = d("fee");
  const serial = d("serial");
  const receipt = d("receipt") === "true";
  return email(origins, "money", {
    subject: `You sent ${recipient} $${d("total")}`,
    pre: `$${d("amount")}${note ? ` for ${note}` : ""}${fee ? `, plus a $${fee} network fee` : ""}. It arrived${d("instant") === "true" ? " instantly" : ""}.`,
    blocks: [
      eyebrow(`You sent ${recipient}`),
      figure("$", d("amount")),
      ...(note ? [lede(`for ${note}`)] : []),
      ...(receipt ? [{ kind: "seal", serial, size: 64, why: "Their copy shows this exact mark." } as const] : []),
      rows([
        ["To", d("username") ? `${recipient}, @${d("username")}` : recipient],
        ["Network fee", fee ? `$${fee}` : "", undefined, "whole"],
        ["Total", `$${d("total")}`, "strong", "whole"],
        ["Arrived", stamp(d("sentAt")), undefined, "whole"],
      ]),
      receipt ? button("View receipt", `${origins.site}/r/${serial}`) : button("Open Activity", `${origins.app}/activity`),
    ],
  });
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** A minus sign (U+2212), before money out. */
const MINUS = "−";

/**
 * The monthly statement. `month` is "2026-10"; the amounts are bare ("1,848.45"),
 * `adjustment` and `brought` carry their sign, and a row whose value is "" is left out. No opening or closing balance:
 * an email never shows a balance, and the page has both. With `hideAmounts`
 * the data holds no amounts and neither does the email: an inbox or a lock screen previews the words.
 */
function renderStatement(data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const n = Number(d("month").slice(5, 7));
  const year = d("month").slice(0, 4);
  const name = MONTH_NAMES[n - 1] ?? "";
  const subject = `Your ${name} statement`;
  const open = button("Open statement", `${origins.app}/statements/${d("month")}`);
  if (d("hideAmounts") === "true") {
    const see = `See what came in and went out in ${name}.`;
    return email(origins, "statement", { subject, pre: see, blocks: [heading(`${subject} is ready.`), lede(see), open] });
  }
  const change = (v: string): string => (v === "" ? "" : `${v.slice(0, 1)}$${v.slice(1)}`);
  const into = (v: string): string => (v === "" ? "" : `+$${v}`);
  const out = (v: string): string => (v === "" ? "" : `${MINUS}$${v}`);
  const count = d("paidCount");
  const row = (label: string, value: string): Row => [label, value, undefined, "whole"];
  return email(origins, "statement", {
    subject,
    pre: `$${d("in")} in, $${d("out")} out.`,
    blocks: [
      eyebrow(`${name} ${year}`),
      rows([
        row(count === "0" ? "Paid to you" : `Paid to you, ${count} ${count === "1" ? "payment" : "payments"}`, into(d("paidIn"))),
        row("From people on Settle", into(d("people"))),
        row("Cashed out", out(d("cashedOut"))),
        row("Cash-out returned", into(d("returned"))),
        row("Sent to people", out(d("sent"))),
        row("Withdrawn to saved addresses", out(d("withdrawn"))),
        row("Network fees", out(d("fees"))),
        row("Balance brought over", change(d("brought"))),
        row("Adjustment, made by Settle", change(d("adjustment"))),
      ]),
      small("Cash-out fees come out of the naira you receive, so they aren't in this list."),
      open,
    ],
  });
}

export function renderNotification(template: NotifyTemplate, data: Record<string, string>, origins: MessageOrigins): RenderedNotification {
  // A step-up code is the same kind of message to the person as a sign-in code, but it does not sign them in.
  if (template === "sign_in_code" || template === "step_up_code") {
    const code = data["code"] ?? "";
    const spaced = code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
    const pre = "It expires in 10 minutes. If you didn't ask for it, you can ignore this email.";
    const blocks: Block[] = [...(template === "sign_in_code" ? [eyebrow("Use this code to sign in to Settle.")] : []), { kind: "code", code: spaced }, lede(pre)];
    return { ...email(origins, "account", { subject: `Your Settle code is ${spaced}`, pre, blocks }), sms: codeSms(spaced, code, origins.app) };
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
  if (template === "account_unfrozen") return renderAccountUnfrozen(origins);
  if (template === "new_sign_in") return renderNewSignIn(data, origins);
  if (template === "admin_invite") return renderAdminInvite(data, origins);
  if (template === "welcome") return renderWelcome(data, origins);
  if (template === "payment_sent") return renderPaymentSent(data, origins);
  if (template === "monthly_statement") return renderStatement(data, origins);
  return renderPaymentReceived(data, origins);
}
