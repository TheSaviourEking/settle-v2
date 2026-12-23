import { describe, expect, it } from "vitest";
import { emailShell, type Block } from "./email.js";
import { renderNotification, type NotifyTemplate } from "./index.js";

/** As on staging: the app and the public site on their own addresses. */
const STAGING = { app: "https://app.example.test", site: "https://example.test" };
const SUPPORT = "support@settleme.cash";

const LIMIT = { moved: "200", balance: "1,648.50", tier: "1", t1: "200", t2: "2,000", t3: "10,000", idNames: "NIN and BVN", verifyUrl: `${STAGING.app}/settings/verify` };
const CASHOUT = { bank: "Kuda", last4: "4821", amount: "400.00", ngnOut: "1", ngnNet: "1", got: "1", fee: "1", rate: "1", feePercent: "0.8", seconds: "7", retryUrl: `${STAGING.app}/cash-out` };

/** Every template with data that reaches each of its variants. The type makes a new template fail here until it is added. */
const SAMPLES: Record<NotifyTemplate, Array<Record<string, string>>> = {
  sign_in_code: [{ code: "482913" }],
  step_up_code: [{ code: "482913" }],
  payment_received: [{ payer: "Hans", amount: "$4.00", serial: "STL-1" }, { payer: "Tunde", amount: "$6.00", via: "send", note: "Photos" }],
  cashout_done: [CASHOUT],
  cashout_slow: [CASHOUT],
  cashout_returned: [CASHOUT],
  withdraw_address_added: [{ label: "Ledger", address: "0x12…ab34", usableFrom: "2026-11-21T09:05:00.000Z" }],
  request_received: [{ requester: "Ada", amount: "5.00", url: `${STAGING.app}/requests` }],
  identity_verified: [{ tier: "2", dailyUsd: "2,000", nextDailyUsd: "10,000", idName: "NIN", verifiedAt: "2026-11-16T14:14:00.000Z", url: STAGING.app }],
  limit_reached: [{ ...LIMIT, nextTier: "2" }, { ...LIMIT, nextTier: "" }],
  verification_review: [{}, { refused: "true" }, { refused: "true", refusedKind: "id" }, { refused: "true", refusedKind: "id_pair" }],
  contact_changed: [{ what: "email", changedAt: "2026-12-08T13:32:00.000Z", until: "2026-12-09T13:32:00.000Z", token: "TKN_abc-123" }],
  recovery_complete: [{ until: "2026-12-09T13:32:00.000Z" }],
  account_frozen: [{}],
  account_unfrozen: [{}],
  new_sign_in: [{ device: "Chrome on Android", at: "2026-12-22T20:40:00.000Z", token: "TKN_abc-123" }, { device: "a new device", at: "2026-12-22T20:40:00.000Z", token: "TKN_abc-123" }],
  admin_invite: [{ inviter: "Ada", role: "Operations", link: "https://admin.example.test/join#t=abc" }],
  welcome: [{ username: "ada", name: "Ada" }],
  payment_sent: [{ recipient: "Tunde Bakare", username: "tunde", amount: "50.00", fee: "0.05", total: "50.05", serial: "STL-7H3D-5120", receipt: "true", instant: "true" }],
  monthly_statement: [{ month: "2026-10", paidIn: "2.00", paidCount: "1", in: "2.00", out: "0.00" }, { month: "2026-10", hideAmounts: "true" }],
};
const all = () =>
  (Object.entries(SAMPLES) as Array<[NotifyTemplate, Array<Record<string, string>>]>).flatMap(([template, list]) =>
    list.map((data) => ({ template, name: `${template} ${JSON.stringify(data)}`, r: renderNotification(template, data, STAGING) })),
  );

const unesc = (s: string): string => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const hrefs = (html: string): string[] => [...html.matchAll(/href="([^"]*)"/g)].map((m) => unesc(m[1] ?? ""));
const buttons = (html: string): number => html.match(/class="btn"/g)?.length ?? 0;
const imgs = (html: string): string[] => html.match(/<img\b[^>]*>/g) ?? [];

describe("every template on the shell", () => {
  it("renders with no settleme.cash when the origins are staging's", () => {
    for (const { name, r } of all()) {
      for (const part of [r.subject, r.html, r.text, r.sms]) expect(part.replaceAll(SUPPORT, ""), name).not.toContain("settleme.cash");
    }
  });

  it("the new sign-in notice names the device and time only, with one button to the app's not-me page", () => {
    const data = { device: "Chrome on Android", at: "2026-12-22T20:40:00.000Z", token: "TKN_abc-123" };
    const r = renderNotification("new_sign_in", data, STAGING);
    expect(r.subject).toBe("New sign-in to Settle on Chrome on Android");
    expect(r.text).toContain("Your account was opened on a new device.");
    expect(r.text).toContain("Device: Chrome on Android");
    expect(r.text).toContain("When: 21:40 on 22 Dec 2026, Lagos time");
    expect(r.text).toContain("If it wasn't, sign that device out now. Money can't leave without a fresh code.");
    expect(r.text).toContain(`It wasn't me: ${STAGING.app}/not-me/device?t=TKN_abc-123`);
    expect(hrefs(r.html)).toEqual([`${STAGING.app}/not-me/device?t=TKN_abc-123`, STAGING.site]);
    expect(buttons(r.html)).toBe(1);
    expect(r.sms).toBe("");
    for (const part of [r.text, r.html]) expect(part).not.toMatch(/Lagos, Nigeria|Near|balance is safe/);
    const unsure = renderNotification("new_sign_in", { ...data, device: "a new device" }, STAGING);
    expect(unsure.subject).toBe("New sign-in to Settle on a new device");
    expect(unsure.text).not.toContain("Device:");
  });

  it("takes its logo and footer link from the site, and the not-me link from the app", () => {
    const r = renderNotification("contact_changed", SAMPLES.contact_changed[0] ?? {}, STAGING);
    expect(r.html).toContain(`src="${STAGING.site}/m/settle.png?s=40&amp;t=l"`);
    expect(hrefs(r.html)).toEqual([`${STAGING.app}/not-me?t=TKN_abc-123`, STAGING.site]);
    expect(r.text).toContain(`Settle will never ask for your sign-in code. ${STAGING.site}`);
    expect(r.sms).toContain("Open app.example.test/not-me?t=TKN_abc-123");
  });

  it("text part writes every html link out", () => {
    for (const { name, r } of all()) {
      expect(hrefs(r.html).length, name).toBeGreaterThan(0);
      for (const href of hrefs(r.html)) expect(r.text, name).toContain(href);
    }
  });

  it("has at most one button, and a code email has none and no link but the footer's", () => {
    for (const { name, r } of all()) expect(buttons(r.html), name).toBeLessThanOrEqual(1);
    for (const t of ["sign_in_code", "step_up_code"] as const) {
      const r = renderNotification(t, { code: "482913" }, STAGING);
      expect(buttons(r.html)).toBe(0);
      expect(hrefs(r.html)).toEqual([STAGING.site]);
    }
    expect(buttons(renderNotification("cashout_returned", CASHOUT, STAGING).html)).toBe(1);
  });

  it("every table has role=presentation and the one style block holds only the dark media query", () => {
    for (const { name, r } of all()) {
      const tables = r.html.match(/<table\b[^>]*>/g) ?? [];
      expect(tables.length, name).toBeGreaterThan(0);
      for (const t of tables) expect(t, name).toContain('role="presentation"');
      expect(r.html.match(/<style\b/g), name).toHaveLength(1);
      const css = /<style>([\s\S]*?)<\/style>/.exec(r.html)?.[1] ?? "";
      expect(css, name).toMatch(/^@media \(prefers-color-scheme:dark\)\{(?:[^{}]+\{[^{}]*\})+\}$/);
      expect(r.html, name).not.toMatch(/display:\s*(flex|grid)|var\(--|@font-face|@import|<link\b/);
    }
  });

  it("says why it was sent, and only where that is true", () => {
    const foot = (t: NotifyTemplate) => renderNotification(t, SAMPLES[t][0] ?? {}, STAGING).text;
    const money = "You get emails about money in and out so nothing moves without you knowing. They can't be turned off.";
    const security = "Security emails can't be turned off.";
    for (const t of ["payment_received", "payment_sent", "cashout_done", "cashout_slow", "cashout_returned"] as const) expect(foot(t), t).toContain(money);
    for (const t of ["withdraw_address_added", "identity_verified", "verification_review", "contact_changed", "recovery_complete", "account_frozen", "account_unfrozen"] as const) {
      expect(foot(t), t).toContain(security);
    }
    expect(foot("welcome")).toContain("You created a Settle account with this email address.");
    expect(foot("limit_reached")).toContain("You get limit emails so a payment is never turned away without you knowing.");
    expect(foot("sign_in_code")).toContain("Someone asked for a Settle code for this email address.");
    expect(foot("step_up_code")).toContain("Someone asked for a Settle code for this email address.");
    // An invite is not about an account yet: it claims no reason.
    expect(foot("admin_invite")).not.toMatch(/turned off|You get|You asked/);
  });

  it("says where an email that can be switched off is switched off, on this environment's app", () => {
    for (const [template, why] of [
      ["limit_reached", "You get limit emails so a payment is never turned away without you knowing."],
      ["request_received", "You get these emails when someone on Settle asks you for money."],
    ] as const) {
      for (const origins of [STAGING, { site: "https://settle.example", app: "https://app.settle.example" }]) {
        const r = renderNotification(template, SAMPLES[template][0] ?? {}, origins);
        const url = `${origins.app}/settings/notifications`;
        expect(r.text).toContain(`${why} Turn them off in Settings, Notifications: ${url}\n`);
        expect(r.html).toContain(`Turn them off in <a href="${url}"`);
        expect(r.html).toContain(">Settings, Notifications</a>.");
      }
    }
    // Nothing that cannot be switched off sends people to the switches.
    for (const t of ["payment_received", "identity_verified", "verification_review", "sign_in_code", "welcome", "admin_invite", "account_frozen"] as const) {
      const r = renderNotification(t, SAMPLES[t][0] ?? {}, STAGING);
      expect(`${r.text} ${r.html}`, t).not.toContain("settings/notifications");
    }
  });

  // Before the statement email exists, so it cannot ship without saying where it is switched off.
  it("links the statement's footer to the switches too", () => {
    const r = emailShell({ origins: STAGING, subject: "s", pre: "p", blocks: [], foot: "statement" });
    const url = `${STAGING.app}/settings/notifications`;
    expect(r.text).toContain(`You get this on the 1st of each month. Turn statements off in Settings, Notifications: ${url}\n`);
    expect(r.html).toContain(`Turn statements off in <a href="${url}"`);
  });

  it("keeps one-time links out of the inbox preview", () => {
    const preheader = (html: string) => /<span style="display:none">([^<]*)<\/span>/.exec(html)?.[1] ?? "";
    /** What a client can quote from the message: the markup and its attributes gone. */
    const words = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]*>/g, " ");
    for (const [template, data, url, token] of [
      ["admin_invite", SAMPLES.admin_invite[0], "https://admin.example.test/join#t=abc", "t=abc"],
      ["contact_changed", SAMPLES.contact_changed[0], `${STAGING.app}/not-me?t=TKN_abc-123`, "TKN_abc-123"],
    ] as const) {
      const r = renderNotification(template, data ?? {}, STAGING);
      expect(preheader(r.html), template).not.toBe("");
      for (const secret of [url, token]) {
        expect(preheader(r.html), template).not.toContain(secret);
        expect(words(r.html), template).not.toContain(secret);
      }
      expect(buttons(r.html), template).toBe(1);
      expect(hrefs(r.html), template).toContain(url);
      expect(r.text, template).toContain(url);
    }
  });

  it("user text is escaped and never becomes a link", () => {
    const evil = '<a href="https://evil.test">Hans</a>';
    const rendered = [
      renderNotification("payment_received", { payer: evil, amount: "$1.00" }, STAGING),
      renderNotification("payment_received", { payer: evil, amount: "$1.00", via: "send", note: evil }, STAGING),
      renderNotification("request_received", { requester: evil, amount: "1.00", note: evil, url: `${STAGING.app}/requests` }, STAGING),
      renderNotification("withdraw_address_added", { label: evil, address: "0x12…ab34" }, STAGING),
      renderNotification("admin_invite", { inviter: evil, role: evil, link: "https://admin.example.test/join" }, STAGING),
    ];
    for (const r of rendered) {
      expect(r.html).not.toContain('href="https://evil.test"');
      expect(r.html).toContain("&lt;a href=&quot;https://evil.test&quot;&gt;Hans&lt;/a&gt;");
    }
  });
});

describe("long and hostile user text", () => {
  const markup = '<a href="https://evil.test">x</a>';
  const long = `${"Ada ".repeat(50)}`.slice(0, 200);
  const word = "W".repeat(200);
  const rendered = [long, word, `🎉 ${markup}`, `${word} ${markup} 🎉`].flatMap((text) => [
    renderNotification("payment_received", { payer: text, amount: "$1.00", serial: "STL-1", note: text }, STAGING),
    renderNotification("payment_received", { payer: text, amount: "$1.00", serial: "STL-1", note: text, via: "send", from: "ada" }, STAGING),
    renderNotification("payment_sent", { recipient: text, username: "ada", amount: "1.00", total: "1.00", serial: "STL-1", receipt: "true", note: text }, STAGING),
    renderNotification("welcome", { username: "ada", name: text }, STAGING),
    renderNotification("request_received", { requester: text, note: text, amount: "1.00", url: `${STAGING.app}/requests` }, STAGING),
  ]);

  it("is escaped and never a link", () => {
    for (const r of rendered) {
      expect(hrefs(r.html).filter((h) => !h.startsWith(STAGING.app) && !h.startsWith(STAGING.site))).toEqual([]);
      expect(r.html).not.toContain("<a href=\"https://evil.test");
    }
    expect(rendered.some((r) => r.html.includes("&lt;a href=&quot;https://evil.test&quot;&gt;"))).toBe(true);
  });

  it("can always wrap: it sits in the card's breaking cell, and only a fitted figure or code refuses to", () => {
    for (const r of rendered) {
      expect(r.html).toContain("word-break:break-word");
      for (const [, el] of r.html.matchAll(/style="([^"]*white-space:nowrap[^"]*)"/g)) expect(el).toContain("font-weight:200");
      expect(r.html).not.toMatch(/word-break:keep-all|white-space:pre/);
    }
  });
});

describe("emailShell blocks", () => {
  const blocks: Block[] = [
    { kind: "mark", seed: "ada", size: 72 },
    { kind: "eyebrow", text: "Eyebrow <x>" },
    { kind: "heading", text: "Heading <x>" },
    { kind: "figure", symbol: "₦", value: "566,696.00", size: 56 },
    { kind: "code", code: "482 913" },
    { kind: "lede", text: "Lede <x>" },
    { kind: "rows", rows: [["From <x>", "Hans <x>"], ["Balance now", "$1,648.50", "strong"]] },
    { kind: "steps", rows: [["18:02", "Cash-out started"], ["now", "Waiting <x>", "strong"]] },
    { kind: "seal", serial: "STL-4Q7K-2291", size: 88, why: "Why <x>" },
    { kind: "panel", text: "Panel <x>" },
    { kind: "button", label: "View <x>", url: 'https://example.test/r/a?x=1&y="2"' },
    { kind: "link", label: "See the status", url: "https://app.example.test/activity" },
    { kind: "small", text: "Small <x>" },
  ];
  const out = emailShell({ origins: STAGING, subject: "Subject <x>", pre: "Pre <x>", blocks, foot: "money" });

  it("escapes every block's text", () => {
    expect(out.html).not.toContain("<x>");
    expect(out.html).toContain('href="https://example.test/r/a?x=1&amp;y=&quot;2&quot;"');
    expect(out.html).toContain("<title>Subject &lt;x&gt;</title>");
    expect(out.html).toContain('<span style="display:none">Pre &lt;x&gt;</span>');
  });

  it("writes each block out in the text part, in order", () => {
    expect(out.text).toBe(
      [
        "Eyebrow <x>",
        "Heading <x>",
        "₦566,696.00",
        "482 913",
        "Lede <x>",
        "From <x>: Hans <x>\nBalance now: $1,648.50",
        "18:02: Cash-out started\nnow: Waiting <x>",
        "Receipt STL-4Q7K-2291\nWhy <x>",
        "Panel <x>",
        'View <x>: https://example.test/r/a?x=1&y="2"',
        "See the status: https://app.example.test/activity",
        "Small <x>",
        "You get emails about money in and out so nothing moves without you knowing. They can't be turned off.",
        "Settle will never ask for your sign-in code. https://example.test",
      ].join("\n\n"),
    );
  });

  it("marks the strong row and sets the figure's symbol and cents apart", () => {
    expect(out.html).toContain("<strong>$1,648.50</strong>");
    expect(out.html).not.toContain("<strong>Hans");
    expect(out.html).toMatch(/>₦<\/span>566,696<span[^>]*>\.00<\/span>/);
  });

  it("steps a long amount down to fit a 320px screen, at either size", () => {
    const sizeOf = (symbol: string, value: string, size: 56 | 64) => {
      const { html } = emailShell({ origins: STAGING, subject: "s", pre: "p", blocks: [{ kind: "figure", symbol, value, size }] });
      return Number(/font-size:(\d+)px;font-weight:200;letter-spacing:-\.04em/.exec(html)?.[1]);
    };
    for (const size of [56, 64] as const) {
      expect(sizeOf("$", "400.00", size)).toBe(size);
      expect(sizeOf("₦", "566,696.00", size)).toBe(39);
      expect(sizeOf("₦", "14,166,740.00", size)).toBe(28);
      expect(sizeOf("$", "1,000,000.00", size)).toBe(31);
    }
  });

  it("never breaks a row's label mid-word, however long the value beside it", () => {
    const labels = [...out.html.matchAll(/<td class="hair (?:ink|ink2)" style="([^"]*)"/g)].map((m) => m[1]);
    expect(labels).toHaveLength(2);
    for (const style of labels) expect(style).toContain("word-break:normal");
  });

  it("keeps a value whole only when its row says so, however short its words", () => {
    const { html } = emailShell({ origins: STAGING, subject: "s", pre: "p", blocks: [{ kind: "rows", rows: [["Limit", "$10,000 a day", undefined, "whole"], ["Name", "M".repeat(14)]] }] });
    const values = [...html.matchAll(/<td class="hair ink" align="right" style="([^"]*)"/g)].map((m) => m[1] ?? "");
    expect(values[0]).toContain("word-break:normal");
    expect(values[1]).not.toContain("word-break");
  });

  it("fits the code to a 320px screen", () => {
    const sizeOf = (code: string) => Number(/font-size:(\d+)px;font-weight:200;letter-spacing:\.06em/.exec(emailShell({ origins: STAGING, subject: "s", pre: "p", blocks: [{ kind: "code", code }] }).html)?.[1]);
    expect(sizeOf("482 913")).toBe(42);
    expect(sizeOf("1234")).toBe(56);
  });

  it("draws Marks from the site at twice their size, each with a hidden dark twin and alt text naming whose it is", () => {
    const of = (seed: string) => imgs(out.html).filter((i) => i.includes(`/m/${seed}.png`));
    for (const [seed, size, alt] of [["settle", 20, "Settle"], ["ada", 72, "ada&#39;s Mark"], ["STL-4Q7K-2291", 88, "Payment mark for STL-4Q7K-2291"]] as const) {
      const [light, dark, ...rest] = of(seed);
      expect(rest).toHaveLength(0);
      for (const [img, theme] of [[light, "l"], [dark, "d"]] as const) {
        expect(img).toContain(`src="https://example.test/m/${seed}.png?s=${size * 2}&amp;t=${theme}"`);
        expect(img).toContain(`width="${size}" height="${size}"`);
        expect(img).toContain(`alt="${alt}"`);
      }
      // A client that strips the style block shows the light one alone.
      expect(light).toMatch(/class="ml( ring)?"/);
      expect(light).not.toContain("display:none");
      expect(dark).toMatch(/class="md( ring)?"/);
      expect(dark).toMatch(/style="display:none;/);
    }
    expect(out.html).toContain(".ml{display:none!important}");
    expect(out.html).toContain(".md{display:block!important}");
  });
});
