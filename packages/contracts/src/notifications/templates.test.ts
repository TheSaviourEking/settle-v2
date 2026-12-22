import { describe, expect, it } from "vitest";
import { renderNotification, type NotifyTemplate } from "./index.js";

const ORIGINS = { app: "https://app.settle.test", site: "https://settle.test" };
const render = (template: NotifyTemplate, data: Record<string, string>) => renderNotification(template, data, ORIGINS);

const preheader = (html: string) => (/<span style="display:none">([^<]*)<\/span>/.exec(html)?.[1] ?? "").replace(/&#39;/g, "'");
const buttonHref = (html: string) => /<a href="([^"]*)" class="btnink"/.exec(html)?.[1];
const linkHref = (html: string) => /<a href="([^"]*)" class="ink"/.exec(html)?.[1];
/** The text part's paragraphs, without the footer's two. */
const body = (text: string) => text.split("\n\n").slice(0, -2);

const CASHOUT = {
  ngnOut: "566,696.00", ngnNet: "566,696.00", got: "566,696.00", bank: "Kuda", last4: "4821", seconds: "7", amount: "400.00",
  rate: "1,416.74", feePercent: "0.8", fee: "4,533.57", serial: "STL-9M2C-0448",
  startedAt: "2026-11-16T17:02:00.000Z", arrivedAt: "2026-11-16T17:02:07.000Z", returnedAt: "2026-11-16T17:04:00.000Z",
  retryUrl: `${ORIGINS.app}/cash-out`,
};

describe("the designed emails", () => {
  it("welcome: the link in the subject, the Mark, the three steps and Share my link", () => {
    const r = render("welcome", { username: "ada", name: "Ada" });
    expect(r.subject).toBe("Your link is ready: settle.test/ada");
    expect(preheader(r.html)).toBe("Anyone, anywhere can pay you with it. Money lands as dollars, and you can cash out in seconds.");
    expect(body(r.text)).toEqual([
      "Welcome, Ada. Your link is ready.",
      "settle.test/ada",
      "Anyone, anywhere can pay you with it. The money lands in your balance as dollars, and you can cash out to your bank whenever you like. Most cash-outs arrive in seconds.",
      "1: Put your link in your bio, invoices and chats.\n2: Someone pays it. You get a notification and a receipt.\n3: Keep it in dollars, or cash out to your bank.",
      `Share my link: ${ORIGINS.app}/share`,
      "That circle is your Mark. It's drawn from your username, so it's yours alone, and it appears beside your name wherever you get paid.",
    ]);
    expect(buttonHref(r.html)).toBe(`${ORIGINS.app}/share`);
    expect(r.html).toContain("/m/ada.png?s=144");
    expect(r.text).toContain("You created a Settle account with this email address.");
    expect(r.sms).toBe("");
  });

  it("payment_received: the note leads the preheader, then the receipt's Mark, the rows and View receipt", () => {
    const r = render("payment_received", { payer: "Hans Becker", amount: "$400.00", serial: "STL-4Q7K-2291", note: "Logo design", paidAt: "2026-11-16T11:04:00.000Z" });
    expect(r.subject).toBe("Hans Becker paid you $400.00");
    expect(preheader(r.html)).toBe("For Logo design. It's in your balance now. Receipt STL-4Q7K-2291.");
    expect(body(r.text)).toEqual([
      "Hans Becker paid you",
      "$400.00",
      "for Logo design",
      "Receipt STL-4Q7K-2291\nTheir copy shows this exact mark. That's how you both know it's the same payment.",
      "From: Hans Becker\nNote: Logo design\nPaid: 12:04 on 16 Nov 2026, Lagos time",
      `View receipt: ${ORIGINS.site}/r/STL-4Q7K-2291`,
    ]);
    expect(buttonHref(r.html)).toBe(`${ORIGINS.site}/r/STL-4Q7K-2291`);
    expect(r.text).not.toMatch(/balance now:|Berlin/i);
  });

  it("payment_received from nobody named does not promise a payer's copy", () => {
    const r = render("payment_received", { amount: "$3.00", serial: "STL-4Q7K-2291" });
    expect(r.text).toContain("Receipt STL-4Q7K-2291\nThis mark is drawn from the receipt number, so it can't be moved onto another payment.");
    expect(r.text).not.toContain("copy shows");
  });

  it("payment_received via a send: the sender's Mark leads, then the note, the rows and View receipt", () => {
    const r = render("payment_received", { payer: "Tunde", amount: "$60.00", serial: "STL-2P8V-7731", via: "send", note: "Second shooter, Saturday", from: "tunde", paidAt: "2026-11-16T15:22:00.000Z" });
    expect(r.subject).toBe("Tunde sent you $60.00");
    expect(preheader(r.html)).toBe("For Second shooter, Saturday. It's in your balance now.");
    expect(body(r.text)).toEqual([
      "Tunde\n@tunde sent you",
      "$60.00",
      "for Second shooter, Saturday",
      "Arrived: 16:22 on 16 Nov 2026, Lagos time\nReceipt: STL-2P8V-7731",
      `View receipt: ${ORIGINS.site}/r/STL-2P8V-7731`,
    ]);
    expect(r.html).toContain("/m/tunde.png?s=88");
    expect(buttonHref(r.html)).toBe(`${ORIGINS.site}/r/STL-2P8V-7731`);
    expect(r.text).not.toMatch(/Say thanks|Balance now/);
  });

  const SENT = { recipient: "Tunde Bakare", username: "tunde", amount: "50.00", fee: "0.05", total: "50.05", note: "Photos", serial: "STL-7H3D-5120", receipt: "true", instant: "true", sentAt: "2026-11-16T09:15:00.000Z" };

  it("payment_sent: the total in the subject, the fee itemised, the Mark and View receipt, no SMS", () => {
    const r = render("payment_sent", SENT);
    expect(r.subject).toBe("You sent Tunde Bakare $50.05");
    expect(preheader(r.html)).toBe("$50.00 for Photos, plus a $0.05 network fee. It arrived instantly.");
    expect(body(r.text)).toEqual([
      "You sent Tunde Bakare",
      "$50.00",
      "for Photos",
      "Receipt STL-7H3D-5120\nTheir copy shows this exact mark.",
      "To: Tunde Bakare, @tunde\nNetwork fee: $0.05\nTotal: $50.05\nArrived: 10:15 on 16 Nov 2026, Lagos time",
      `View receipt: ${ORIGINS.site}/r/STL-7H3D-5120`,
    ]);
    expect(r.html).toContain("<strong>$50.05</strong>");
    expect(buttonHref(r.html)).toBe(`${ORIGINS.site}/r/STL-7H3D-5120`);
    expect(r.text).toContain("They can't be turned off.");
    expect(r.sms).toBe("");
  });

  it("payment_sent without a note, a fee or a receipt claims none of them", () => {
    const r = render("payment_sent", { ...SENT, note: "", fee: "", total: "50.00", receipt: "", instant: "" });
    expect(r.subject).toBe("You sent Tunde Bakare $50.00");
    expect(preheader(r.html)).toBe("$50.00. It arrived.");
    expect(body(r.text).join("\n")).not.toMatch(/Network fee|for |View receipt|copy shows/);
    expect(buttonHref(r.html)).toBe(`${ORIGINS.app}/activity`);
  });

  it("cashout_done: a long wait is told in minutes, and past an hour not at all", () => {
    const slow = render("cashout_done", { ...CASHOUT, seconds: "1500" });
    expect(preheader(slow.html)).toBe("Arrived in 25 minutes at Kuda ···4821. You sent $400.00.");
    expect(body(slow.text)).toContain("It arrived in 25 minutes.");
    const dayLate = render("cashout_done", { ...CASHOUT, seconds: "93784" });
    expect(preheader(dayLate.html)).toBe("It arrived at Kuda ···4821. You sent $400.00.");
    expect(body(dayLate.text)).toContain("It arrived.");
    expect(dayLate.text).not.toContain("93784");
  });

  it("cashout_done: the naira figure, the rows, the receipt number's Mark and Activity", () => {
    const r = render("cashout_done", CASHOUT);
    expect(r.subject).toBe("₦566,696.00 is in your Kuda account");
    expect(preheader(r.html)).toBe("Arrived in 7 seconds at Kuda ···4821. You sent $400.00.");
    expect(body(r.text)).toEqual([
      "Cashed out to Kuda ···4821",
      "₦566,696.00",
      "It arrived in 7 seconds.",
      "You sent: $400.00\nRate: $1 = ₦1,416.74\nFee, 0.8% set by Settle: ₦4,533.57\nYou got: ₦566,696.00\nArrived: 18:02 on 16 Nov 2026, Lagos time",
      "Reference STL-9M2C-0448",
      `Open Activity: ${ORIGINS.app}/activity`,
    ]);
    expect(buttonHref(r.html)).toBe(`${ORIGINS.app}/activity`);
    expect(r.text).not.toContain("/r/");
  });

  it("names nobody by a first name under a seal: a title or an article is not one", () => {
    for (const payer of ["Dr. Hans", "The Acme Co"]) {
      const got = render("payment_received", { payer, amount: "$1.00", serial: "STL-4Q7K-2291" });
      const sent = render("payment_sent", { recipient: payer, amount: "1.00", total: "1.00", serial: "STL-4Q7K-2291", receipt: "true" });
      for (const r of [got, sent]) expect(r.text).toContain("Their copy shows this exact mark.");
      for (const r of [got, sent]) expect(r.text).not.toContain("'s copy");
    }
  });

  it("lets every row of user text break, and keeps the values we format whole", () => {
    const value = (html: string, text: string) => [...html.matchAll(/<td class="hair ink" align="right" style="([^"]*)">(?:<strong>)?([^<]*)/g)].find((m) => m[2] === text)?.[1];
    const word = "M".repeat(14);
    const added = render("withdraw_address_added", { label: word, address: "0x12…ab34", usableFrom: "2026-11-21T09:05:00.000Z" });
    const got = render("payment_received", { payer: "Chukwuemekammm", amount: "$1.00", serial: "STL-4Q7K-2291", note: word, paidAt: "2026-11-16T11:04:00.000Z" });
    const sent = render("payment_sent", { recipient: word, amount: "1.00", fee: "0.10", total: "1.10", sentAt: "2026-11-16T11:04:00.000Z" });
    for (const [r, text] of [[added, word], [got, word], [got, "Chukwuemekammm"], [sent, word]] as const) {
      expect(value(r.html, text)).toBeDefined();
      expect(value(r.html, text)).not.toContain("word-break");
    }
    for (const [r, text] of [[added, "0x12…ab34"], [got, "12:04 on 16 Nov 2026, Lagos time"], [sent, "$0.10"], [sent, "$1.10"]] as const) {
      expect(value(r.html, text)).toContain("word-break:normal");
    }
  });

  it("cashout_slow: the steps so far, both outcomes, and a quiet link rather than a button", () => {
    const r = render("cashout_slow", CASHOUT);
    expect(r.subject).toBe("Your cash-out is taking a little longer");
    expect(preheader(r.html)).toBe("₦566,696.00 to Kuda ···4821 is on its way. Your money is safe either way.");
    expect(body(r.text)).toEqual([
      "On its way to Kuda ···4821",
      "₦566,696.00",
      "Most cash-outs land in seconds. This one is waiting for the bank to confirm, which can take up to 25 minutes.",
      "18:02: Cash-out started\nnow: Waiting for Kuda to confirm",
      "Where your money is: Held for this transfer\nIf the bank says no: Back in your balance, in full",
      "Either way nothing is lost. We'll email you the moment it lands, or the moment it's back. You don't need to do anything.",
      `See the status: ${ORIGINS.app}/activity`,
    ]);
    expect(buttonHref(r.html)).toBeUndefined();
    expect(linkHref(r.html)).toBe(`${ORIGINS.app}/activity`);
  });

  it("cashout_returned: where the money is, the steps, and Try again", () => {
    const r = render("cashout_returned", CASHOUT);
    expect(r.subject).toBe("$400.00 is back in your balance");
    expect(preheader(r.html)).toBe("Your cash-out to Kuda ···4821 didn't go through. Nothing is lost.");
    expect(body(r.text)).toEqual([
      "Your cash-out to Kuda ···4821 didn't go through.",
      "$400.00",
      "is back in your balance.",
      "Nothing left your account and nothing is lost.",
      "18:02: Cash-out started\n18:04: Returned to your balance, $400.00",
      "You can try again now. Most retries arrive within a minute. If this one doesn't, we'll look into it and message you. You don't need to contact us.",
      `Try again: ${ORIGINS.app}/cash-out`,
    ]);
    expect(r.html).toContain('class="warn"');
    expect(buttonHref(r.html)).toBe(`${ORIGINS.app}/cash-out`);
  });

  it("limit_reached leads with the figure and puts the button before its small print", () => {
    const r = render("limit_reached", { moved: "200.00", balance: "1,648.50", tier: "1", t1: "200", t2: "2,000", t3: "10,000", nextTier: "2", nextAsk: "Verify your NIN and BVN", idNames: "NIN and BVN", verifyUrl: `${ORIGINS.app}/settings/verify` });
    expect(body(r.text).slice(0, 3)).toEqual(["You've moved", "$200.00", "today, the most Tier 1 allows. Your balance of $1,648.50 is safe, and the limit resets at midnight, Lagos time."]);
    expect(r.text.indexOf("Raise my limit:")).toBeLessThan(r.text.indexOf("It takes about two minutes."));
    expect(buttonHref(r.html)).toBe(`${ORIGINS.app}/settings/verify`);
  });

  const UNDER = { under: "true", moved: "50.00", balance: "1,648.50", tier: "1", t1: "200", t2: "2,000", t3: "10,000", nextTier: "2", nextAsk: "Verify your NIN and BVN", idNames: "NIN and BVN", verifyUrl: `${ORIGINS.app}/settings/verify` };

  it("limit_reached below the limit says the send would go over it, never that the limit was reached", () => {
    const r = render("limit_reached", UNDER);
    expect(r.subject).toBe("That would go over today's limit");
    expect(preheader(r.html)).toBe("You've moved $50.00 of your $200 today. Verify your NIN and BVN to raise it to $2,000 a day.");
    expect(body(r.text).slice(0, 2)).toEqual([
      "That would go over today's limit.",
      "You've moved $50.00 of your $200 today. Your balance of $1,648.50 is safe, and the limit resets at midnight, Lagos time.",
    ]);
    expect(r.html).not.toContain('font-size:64px');
    expect(`${r.subject}\n${r.html}\n${r.text}`).not.toMatch(/reached|the most Tier/);
    expect(buttonHref(r.html)).toBe(`${ORIGINS.app}/settings/verify`);
  });

  it("limit_reached with nothing moved reads well and draws no $0.00", () => {
    const r = render("limit_reached", { ...UNDER, moved: "0.00", tier: "2", nextTier: "", nextAsk: "" });
    expect(preheader(r.html)).toBe("You haven't moved any money today, and your limit is $2,000 a day. The limit resets at midnight, Lagos time.");
    expect(body(r.text)[1]).toBe("You haven't moved any money today, and your limit is $2,000 a day. Your balance of $1,648.50 is safe, and the limit resets at midnight, Lagos time.");
    expect(`${r.html}\n${r.text}`).not.toContain("$0.00");
  });

  it("withdraw_address_added keeps the label, which anyone holding the account can choose, out of the subject and preheader", () => {
    const label = "Call 0800 now to keep your money";
    const r = render("withdraw_address_added", { label, address: "0x12…ab34", usableFrom: "2026-11-21T09:05:00.000Z" });
    expect(preheader(r.html)).toBe("Address 0x12…ab34. It can receive money from you from 10:05 on 21 Nov 2026, Lagos time.");
    expect(r.subject).not.toContain(label);
    expect(body(r.text).slice(0, 2)).toEqual(["A new address was added to your Settle account", "Address 0x12…ab34."]);
    expect(r.text.split(label)).toHaveLength(2);
    expect(r.text).toContain(`Name: ${label}`);
  });

  it("payment_sent names the recipient in full in the subject, so a title never stands alone", () => {
    const r = render("payment_sent", { recipient: "Dr. Tunde Bakare", amount: "50.00", fee: "0.05", total: "50.05" });
    expect(r.subject).toBe("You sent Dr. Tunde Bakare $50.05");
    expect(body(r.text)[0]).toBe("You sent Dr. Tunde Bakare");
  });

  it("identity_verified shows the person's Mark and the new limit as the figure", () => {
    const r = render("identity_verified", { username: "ada", tier: "2", dailyUsd: "2,000", nextDailyUsd: "10,000", idName: "NIN and BVN", verifiedAt: "2026-11-16T14:14:00.000Z", url: ORIGINS.app });
    expect(preheader(r.html)).toBe("Your NIN and BVN matched your name. Tier 2 starts now.");
    expect(r.html).toContain("/m/ada.png?s=144");
    expect(body(r.text).slice(0, 3)).toEqual(["Tier 2. You can now move up to", "$2,000", "a day. Your NIN and BVN matched the name on your bank account, so payers now see Identity verified on your link."]);
  });

  it("sign_in_code sets the code as the code block, and only a sign-in is told it signs in", () => {
    const r = render("sign_in_code", { code: "482913" });
    expect(body(r.text)).toEqual(["Use this code to sign in to Settle.", "482 913", "It expires in 10 minutes. If you didn't ask for it, you can ignore this email."]);
    expect(render("step_up_code", { code: "482913" }).text).not.toContain("sign in to Settle");
  });

  it("contact_changed tells the old contact why they got it", () => {
    const r = render("contact_changed", { what: "email", changedAt: "2026-12-08T13:32:00.000Z", until: "2026-12-09T13:32:00.000Z", token: "abc" });
    expect(r.text).toContain("We sent this to the email that was on your account before the change. Security emails can't be turned off.");
  });
});
