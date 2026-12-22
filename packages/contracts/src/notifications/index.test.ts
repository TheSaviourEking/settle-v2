import { describe, expect, it } from "vitest";
import { renderNotification as render, type NotifyTemplate } from "./index.js";

const ORIGINS = { app: "https://app.settle.test", site: "https://settle.test" };
const renderNotification = (template: NotifyTemplate, data: Record<string, string>) => render(template, data, ORIGINS);

describe("renderNotification", () => {
  it("sign_in_code spaces the code after the third digit", () => {
    const r = renderNotification("sign_in_code", { code: "482913" });
    expect(r.subject).toBe("Your Settle code is 482 913");
    expect(r.text).toContain("It expires in 10 minutes. If you didn't ask for it, you can ignore this email.");
    expect(r.html).toContain("482 913");
    expect(r.sms).toBe("Your Settle code is 482913. It expires in 10 minutes.");
  });
  it("payment_received names the payer and the receipt", () => {
    const r = renderNotification("payment_received", { payer: "Ada", amount: "$12.00", serial: "S-001" });
    expect(r.subject).toBe("Ada paid you $12.00");
    expect(r.html).toContain('<span style="display:none">It&#39;s in your balance now. Receipt S-001.</span>');
    expect(r.text).toContain("Receipt S-001\n");
    expect(r.sms).toBe("Ada paid you $12.00. It's in your balance now. Receipt S-001.");
  });
  it("payment_received without a payer name says Someone, and omits a missing receipt", () => {
    const r = renderNotification("payment_received", { amount: "$12.00" });
    expect(r.subject).toBe("Someone paid you $12.00");
    expect(r.text).not.toContain("Receipt");
  });
  it("payment_received via a send: the comms Received money subject and pre-text", () => {
    const r = renderNotification("payment_received", { payer: "Ada Okafor", amount: "$50.00", serial: "STL-2P8V-7731", via: "send", note: "Second shooter, Saturday" });
    expect(r.subject).toBe("Ada Okafor sent you $50.00");
    expect(r.text).toContain("for Second shooter, Saturday");
    expect(r.text).toContain("Receipt: STL-2P8V-7731");
    expect(r.html).toContain('<span style="display:none">For Second shooter, Saturday. It&#39;s in your balance now.</span>');
    expect(r.sms).toBe("Ada Okafor sent you $50.00. For Second shooter, Saturday. It's in your balance now.");
  });
  it("payment_received via a send without a note or a name", () => {
    const r = renderNotification("payment_received", { amount: "$50.00", via: "send" });
    expect(r.subject).toBe("Someone sent you $50.00");
    expect(r.text).toContain("It's in your balance now.");
    expect(r.text).not.toContain("For ");
  });
  it("escapes html in names", () => {
    const r = renderNotification("payment_received", { payer: "<b>x</b>", amount: "$1.00" });
    expect(r.html).not.toContain("<b>x</b>");
    expect(r.html).toContain("&lt;b&gt;x&lt;/b&gt; paid you $1.00");
    expect(r.html).toContain("&lt;b&gt;x&lt;/b&gt; paid you</p>");
  });

  it("cashout_done: the comms subject, pre-text and figure rows", () => {
    const r = renderNotification("cashout_done", {
      ngnOut: "561,125.18", bank: "Kuda", last4: "4821", seconds: "7", amount: "400.00", rate: "1,416.74", feePercent: "0.8", fee: "4,533.57", got: "561,125.18",
    });
    expect(r.subject).toBe("₦561,125.18 is in your Kuda account");
    expect(r.text).toContain("Cashed out to Kuda ···4821");
    expect(r.text).toContain("It arrived in 7 seconds.");
    expect(r.text).toContain("You sent: $400.00\nRate: $1 = ₦1,416.74\nFee, 0.8% set by Settle: ₦4,533.57\nYou got: ₦561,125.18");
    expect(r.html).toContain("Fee, 0.8% set by Settle");
    expect(r.html).toContain("Arrived in 7 seconds at Kuda ···4821. You sent $400.00.");
  });
  it("cashout_slow: the comms subject and pre-text", () => {
    const r = renderNotification("cashout_slow", { ngnNet: "561,125.18", bank: "Kuda", last4: "4821" });
    expect(r.subject).toBe("Your cash-out is taking a little longer");
    expect(r.html).toContain('<span style="display:none">₦561,125.18 to Kuda ···4821 is on its way. Your money is safe either way.</span>');
  });
  it("cashout_returned: the comms subject, pre-text, lede and a Try again link", () => {
    const r = renderNotification("cashout_returned", { amount: "400.00", bank: "Kuda", last4: "4821", retryUrl: "https://app.example/cash-out" });
    expect(r.subject).toBe("$400.00 is back in your balance");
    expect(r.html).toContain('<span style="display:none">Your cash-out to Kuda ···4821 didn&#39;t go through. Nothing is lost.</span>');
    expect(r.text).toContain("Your cash-out to Kuda ···4821 didn't go through.");
    expect(r.text).toContain("Nothing left your account and nothing is lost.");
    expect(r.text).toContain("Try again: https://app.example/cash-out");
    expect(r.html).toContain('<a href="https://app.example/cash-out"');
    expect(r.html).toContain(">Try again</a>");
  });
  it("cash-out copy never says sorry, free or always, and escapes what it is given", () => {
    for (const t of ["cashout_done", "cashout_slow", "cashout_returned"] as const) {
      const r = renderNotification(t, { bank: "<b>", last4: "1", amount: "1.00", ngnOut: "1", ngnNet: "1", got: "1", fee: "1", rate: "1", feePercent: "1", seconds: "1", retryUrl: "https://x" });
      expect(`${r.subject} ${r.text}`).not.toMatch(/sorry|free|always/i);
      expect(r.html).not.toContain("<b>");
    }
  });
  it("withdraw_address_added: the security subject, the Lagos time it becomes usable, the label and a shortened address", () => {
    const r = renderNotification("withdraw_address_added", { label: "My Ledger", address: "0x12…ab34", usableFrom: "2026-11-21T09:05:00.000Z" });
    expect(r.subject).toBe("A new address was added to your Settle account");
    expect(r.text).toContain("It can receive money from you from 10:05 on 21 Nov 2026, Lagos time.");
    expect(r.text).toContain("If this wasn't you, remove it in Settings now. Nothing can be sent to it before then.");
    expect(r.text).toContain("My Ledger");
    expect(r.text).toContain("0x12…ab34");
    expect(r.html).toContain("If this wasn&#39;t you, remove it in Settings now.");
    // A security message goes by SMS too.
    expect(r.sms).toContain("A new address was added to your Settle account");
    expect(r.sms).toContain("My Ledger 0x12…ab34");
    expect(r.sms).toContain("10:05 on 21 Nov 2026, Lagos time");
    expect(r.sms).toContain("It can receive money from you from 10:05 on 21 Nov 2026, Lagos time.");
    expect(r.sms).toContain("If this wasn't you, remove it in Settings now. Nothing can be sent to it before then.");
  });
  it("withdraw_address_added without a label shows the shortened address alone, and escapes the label", () => {
    const plain = renderNotification("withdraw_address_added", { address: "0x12…ab34", usableFrom: "2026-12-31T23:30:00.000Z" });
    expect(plain.text).toContain("It can receive money from you from 00:30 on 1 Jan 2027, Lagos time.");
    expect(plain.sms).toContain("account: 0x12…ab34.");
    const odd = renderNotification("withdraw_address_added", { label: "<b>x</b>", address: "0x12…ab34", usableFrom: "2026-11-21T09:05:00.000Z" });
    expect(odd.html).not.toContain("<b>x</b>");
  });
  it("request_received: who asked, how much, the note, and where to pay", () => {
    const r = renderNotification("request_received", { requester: "Ada Okafor", amount: "50.00", note: "Second shooter", url: "https://app.example/requests" });
    expect(r.subject).toBe("Ada Okafor requested $50.00 for Second shooter");
    expect(r.text).toContain("Tap to review and pay.");
    expect(r.text).toContain("https://app.example/requests");
    expect(r.html).toContain('href="https://app.example/requests"');
    expect(r.sms).toBe("Ada Okafor requested $50.00 for Second shooter. Tap to review and pay. https://app.example/requests");
  });
  it("request_received without a note has no 'for', and escapes the name and note", () => {
    const plain = renderNotification("request_received", { requester: "Ada", amount: "5.00", url: "https://app.example/requests" });
    expect(plain.subject).toBe("Ada requested $5.00");
    const odd = renderNotification("request_received", { requester: "<b>x</b>", amount: "5.00", note: "<i>y</i>", url: "https://app.example/requests" });
    expect(odd.html).not.toContain("<b>x</b>");
    expect(odd.html).not.toContain("<i>y</i>");
  });

  it("contact_changed renders the not-me link in email and SMS", () => {
    const r = renderNotification("contact_changed", { what: "email", changedAt: "2026-12-08T13:32:00.000Z", until: "2026-12-09T13:32:00.000Z", masked: "a···@gmail.com", token: "TKN_abc-123" });
    expect(r.subject).toBe("Your Settle sign-in details changed");
    expect(r.text).toContain("https://app.settle.test/not-me?t=TKN_abc-123");
    expect(r.html).toContain('href="https://app.settle.test/not-me?t=TKN_abc-123"');
    expect(r.sms).toContain("not-me?t=TKN_abc-123");
    expect(r.sms).toMatch(/^Settle: your sign-in details changed at 14:32 on 8 Dec 2026\. Money can't leave your account until 14:32 on 9 Dec 2026\. Not you\? Open app\.settle\.test\/not-me\?t=TKN_abc-123$/);
    expect(r.text).toContain("Getting paid works as normal.");
  });
  it("limit_reached renders the next tier as the strong row", () => {
    const r = renderNotification("limit_reached", { moved: "200", balance: "1,648.50", tier: "1", t1: "200", t2: "2,000", t3: "10,000", nextTier: "2", idNames: "NIN or BVN", verifyUrl: "https://app.example/settings/verify" });
    expect(r.subject).toBe("You've reached today's limit");
    expect(r.text).toContain("Getting paid isn't affected.");
    expect(r.html).toContain("<strong>$2,000 a day</strong>");
    expect(r.html).not.toContain("<strong>$200 a day</strong>");
    expect(r.html).not.toContain("<strong>$10,000 a day</strong>");
    expect(r.html).toContain('href="https://app.example/settings/verify"');
    expect(r.sms).toBe("");
  });
  it("limit_reached on the top tier has no next row to raise", () => {
    const r = renderNotification("limit_reached", { moved: "10,000", balance: "5.00", tier: "3", t1: "200", t2: "2,000", t3: "10,000", nextTier: "", idNames: "NIN or BVN", verifyUrl: "https://app.example/settings/verify" });
    expect(r.html).not.toContain("<strong>");
    expect(r.html).not.toContain("Raise my limit");
  });
  it("identity_verified names the new daily limit", () => {
    const r = renderNotification("identity_verified", { tier: "2", dailyUsd: "2,000", idName: "NIN", verifiedAt: "2026-11-16T14:14:00.000Z", url: "https://app.example" });
    expect(r.subject).toBe("You're verified. Your limit is now $2,000 a day");
    expect(r.sms).toBe("");
  });
  it("the Security templates fill the SMS and the rest do not", () => {
    for (const t of ["recovery_complete", "account_frozen"] as const) {
      const r = renderNotification(t, {});
      expect(r.sms.length).toBeGreaterThan(0);
      expect(r.subject.length).toBeGreaterThan(0);
    }
    expect(renderNotification("verification_review", {}).sms).toBe("");
  });
  it("verification_review has a refusal variant that says the check did not pass and the balance is safe", () => {
    const waiting = renderNotification("verification_review", {});
    const refused = renderNotification("verification_review", { refused: "true" });
    expect(refused.subject).not.toBe(waiting.subject);
    expect(refused.subject).toMatch(/couldn't verify/i);
    expect(refused.text).toMatch(/balance/i);
    expect(refused.sms).toBe("");
  });
  it("limit_reached asks for a document when the next tier is 3, and for nothing while an ID is missing", () => {
    const base = { moved: "2,000", balance: "5.00", tier: "2", t1: "200", t2: "2,000", t3: "10,000", idNames: "NIN and BVN", verifyUrl: "https://app.example/settings/verify" };
    const toThree = renderNotification("limit_reached", { ...base, nextTier: "3", nextAsk: "Add an ID document" });
    expect(toThree.html).toContain('<span style="display:none">Your money is safe. Add an ID document to raise it to $10,000 a day.</span>');
    expect(toThree.text).not.toContain("Verify your");
    expect(toThree.html).toContain("<strong>$10,000 a day</strong>");
    const toTwo = renderNotification("limit_reached", { ...base, tier: "1", nextTier: "2", nextAsk: "Verify your NIN and BVN" });
    expect(toTwo.html).toContain('<span style="display:none">Your money is safe. Verify your NIN and BVN to raise it to $2,000 a day.</span>');
    expect(toTwo.text).toContain("Tier 2, NIN and BVN");
    const missing = renderNotification("limit_reached", { ...base, nextTier: "", nextAsk: "" });
    expect(missing.html).not.toContain("Raise my limit");
    expect(missing.html).toContain('<span style="display:none">Your money is safe. The limit resets at midnight, Lagos time.</span>');
  });
  it("a refused verification_review has one variant per kind, and only the document variant talks about photos", () => {
    const doc = renderNotification("verification_review", { refused: "true", refusedKind: "document" });
    const id = renderNotification("verification_review", { refused: "true", refusedKind: "id" });
    const pair = renderNotification("verification_review", { refused: "true", refusedKind: "id_pair" });
    for (const r of [doc, id, pair]) {
      expect(r.subject).toMatch(/couldn't verify/i);
      expect(r.text).toMatch(/balance/i);
    }
    expect(doc.text).toMatch(/photo/i);
    expect(id.text).not.toMatch(/photo/i);
    expect(pair.text).not.toMatch(/photo/i);
    expect(new Set([doc.text, id.text, pair.text]).size).toBe(3);
    // A refusal queued before the kind existed is the document variant.
    expect(renderNotification("verification_review", { refused: "true" }).text).toBe(doc.text);
  });
  it("no new template names a provider", () => {
    for (const t of ["identity_verified", "limit_reached", "verification_review", "contact_changed", "recovery_complete", "account_frozen"] as const) {
      const r = renderNotification(t, { token: "x", refused: "true" });
      expect(JSON.stringify(r)).not.toMatch(/onswitch|dojah|chainalysis|resend|twilio|termii/i);
    }
  });
});

describe("Phase 5 copy (Task 11)", () => {
  const LIMIT = { moved: "200.00", balance: "1,648.50", tier: "1", t1: "200", t2: "2,000", t3: "10,000", idNames: "NIN and BVN", verifyUrl: "https://app.example/settings/verify" };

  it("verification_review, waiting: we need a little longer, and the email comes within a day", () => {
    const r = renderNotification("verification_review", {});
    expect(r.subject).toBe("We're checking your details");
    expect(r.html).toContain('<span style="display:none">Your money is safe. We need a little longer to check. We&#39;ll email you within a day.</span>');
    expect(r.text).toContain("We need a little longer to check. We'll email you within a day.");
    expect(r.text).toContain("Your limits stay as they are until the check is done. Getting paid works as normal, and you don't need to do anything.");
    expect(r.sms).toBe("");
  });

  it("verification_review refused, refusedKind document: the photos, and how to try again", () => {
    const r = renderNotification("verification_review", { refused: "true", refusedKind: "document" });
    expect(r.subject).toBe("We couldn't verify your details");
    expect(r.html).toContain('<span style="display:none">Your money is safe and your limits are unchanged.</span>');
    expect(r.text).toContain("The photos of your ID document didn't pass the check, so your limits stay as they were. Your balance is safe, and getting paid works as normal.");
    expect(r.text).toContain("You can try again from Settings, Limits. Take each photo in good light, with the whole ID document in view.");
  });

  it("verification_review refused, refusedKind id: no talk of photos or of why, and a person to write to", () => {
    const r = renderNotification("verification_review", { refused: "true", refusedKind: "id" });
    expect(r.subject).toBe("We couldn't verify your details");
    expect(r.text).toContain("We couldn't verify your details, so your limits stay as they were. Your balance is safe, and getting paid works as normal.");
    expect(r.text).toContain("If you think this is wrong, email support@settleme.cash and a person will look at it again.");
    expect(r.text).not.toMatch(/photo|screen|sanction/i);
  });

  it("verification_review refused, refusedKind id_pair: the BVN does not belong to the person on the NIN, names from the data", () => {
    const r = renderNotification("verification_review", { refused: "true", refusedKind: "id_pair", ninLabel: "NIN", bvnLabel: "BVN" });
    expect(r.subject).toBe("We couldn't verify your details");
    expect(r.text).toContain("We couldn't confirm that your BVN belongs to the person on your NIN, so your limits stay as they were. Your balance is safe, and getting paid works as normal.");
    expect(r.text).toContain("If your BVN and NIN records differ, email support@settleme.cash.");
    expect(r.text).not.toMatch(/photo/i);
  });

  it("verification_review refused, refusedKind id_pair without the names never spells an ID name itself", () => {
    const r = renderNotification("verification_review", { refused: "true", refusedKind: "id_pair" });
    expect(r.text).toContain("We couldn't confirm that your two IDs belong to the same person");
    expect(r.text).not.toMatch(/\b(BVN|NIN)\b/);
  });

  it("verification_review refused with no refusedKind (queued before it existed) is the document variant", () => {
    expect(renderNotification("verification_review", { refused: "true" }).text).toBe(renderNotification("verification_review", { refused: "true", refusedKind: "document" }).text);
  });

  it("limit_reached, nextAsk for Tier 2: Verify your NIN and BVN", () => {
    const r = renderNotification("limit_reached", { ...LIMIT, nextTier: "2", nextAsk: "Verify your NIN and BVN" });
    expect(r.html).toContain('<span style="display:none">Your money is safe. Verify your NIN and BVN to raise it to $2,000 a day.</span>');
    expect(r.text).toContain("It takes about two minutes. We check your numbers against your name and keep only the numbers, encrypted.");
    expect(r.html).toContain('href="https://app.example/settings/verify"');
  });

  it("limit_reached, nextAsk for Tier 3: Add an ID document, with its own small print", () => {
    const r = renderNotification("limit_reached", { ...LIMIT, tier: "2", moved: "2,000.00", nextTier: "3", nextAsk: "Add an ID document" });
    expect(r.html).toContain('<span style="display:none">Your money is safe. Add an ID document to raise it to $10,000 a day.</span>');
    expect(r.text).toContain("It takes a few minutes: your address, a photo of your ID document and a selfie. A person checks it, most within an hour.");
    expect(r.text).not.toContain("Verify your");
  });

  it("limit_reached with no ask (a Tier 2 user missing an ID) says only when the limit resets", () => {
    const r = renderNotification("limit_reached", { ...LIMIT, tier: "2", moved: "2,000.00", nextTier: "", nextAsk: "" });
    expect(r.html).toContain('<span style="display:none">Your money is safe. The limit resets at midnight, Lagos time.</span>');
    expect(r.text).not.toMatch(/Verify your|Add an ID document to raise|Raise my limit/);
    expect(r.html).not.toContain("<strong>");
  });

  it("identity_verified for a pair names the NIN and BVN", () => {
    const r = renderNotification("identity_verified", { tier: "2", dailyUsd: "2,000", nextDailyUsd: "10,000", idName: "NIN and BVN", verifiedAt: "2026-11-16T14:14:00.000Z", url: "https://app.example" });
    expect(r.html).toContain('<span style="display:none">Your NIN and BVN matched your name. Tier 2 starts now.</span>');
    expect(r.text).toContain("Your NIN and BVN matched the name on your bank account, so payers now see Identity verified on your link.");
  });

  it("recovery_complete says where the codes go, when money can leave, and who was told, without claiming both kinds were old", () => {
    const r = renderNotification("recovery_complete", { until: "2026-12-09T13:32:00.000Z" });
    expect(r.subject).toBe("You're back in your Settle account");
    expect(r.text).toContain("Your money is safe. Cash-outs and sends unlock at 14:32 on 9 Dec 2026, Lagos time.");
    expect(r.text).toContain("Account recovery is finished, and your sign-in codes come here now.");
    expect(r.text).toContain("We told the email and phone that were on your account before the change.");
    expect(r.text).not.toContain("your old email and phone");
    expect(r.sms).toBe("Settle: you're back in. Your money is safe. Cash-outs and sends unlock at 14:32 on 9 Dec 2026.");
  });

  it("recovery_complete without a time says a day", () => {
    const r = renderNotification("recovery_complete", {});
    expect(r.text).toContain("Your money is safe. Cash-outs and sends unlock a day after the change.");
    expect(r.sms).toBe("Settle: you're back in. Your money is safe. Cash-outs and sends unlock a day after the change.");
  });

  it("account_frozen says what was undone, that money can't leave but signing in works, and promises no time", () => {
    const r = renderNotification("account_frozen", {});
    expect(r.subject).toBe("We stopped the change to your Settle account");
    expect(r.html).toContain('<span style="display:none">Your money is safe. It can&#39;t leave your account while we check, and you can still sign in.</span>');
    expect(r.text).toContain("You told us the recent change to your sign-in details wasn't you. We put your old sign-in details back and signed out every device.");
    expect(r.text).toContain("Money can't leave your account while we check. You can still sign in, your balance is safe, and getting paid works as normal.");
    expect(r.text).toContain("We'll email you when money can leave again. If you need us sooner, email support@settleme.cash.");
    expect(r.sms).toBe("Settle: we stopped the change to your sign-in details. Your money is safe, but it can't leave your account while we check. We'll email you.");
    for (const t of [r.text, r.sms]) {
      expect(t).not.toMatch(/within a day|help you back in/);
    }
  });

  it("the Security SMS fit one GSM-7 segment, except contact_changed, which carries the whole not-me link", () => {
    for (const r of [renderNotification("recovery_complete", { until: "2026-12-09T13:32:00.000Z" }), renderNotification("recovery_complete", {}), renderNotification("account_frozen", {})]) {
      expect(r.sms.length).toBeLessThanOrEqual(160);
      expect(r.sms).toMatch(/^[A-Za-z0-9 .,:'?-]*$/);
    }
  });
});

describe("admin_invite", () => {
  it("admin_invite renders the link and the role, with no exclamation mark", () => {
    const r = renderNotification("admin_invite", { inviter: "Ada", role: "Operations", link: "https://admin.settleme.cash/invite/abc" });
    expect(r.subject).toBe("You're invited to Settle Admin");
    expect(r.text).toBe(
      "You're invited to Settle Admin\n\nAda invited you to Settle Admin as Operations.\n\nCreate your passkey within 48 hours. If you weren't expecting this, you can ignore this email.\n\nCreate your passkey: https://admin.settleme.cash/invite/abc\n\nSettle will never ask for your sign-in code. https://settle.test",
    );
    expect(r.html).toContain("https://admin.settleme.cash/invite/abc");
    expect(r.sms).toBe("");
    expect(`${r.subject}${r.text}`).not.toContain("!");
  });
});
