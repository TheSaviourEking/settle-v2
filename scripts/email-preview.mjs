/**
 * Writes every email as HTML, light and dark, with made-up sample data, for looking at and for screenshots:
 *
 *   pnpm turbo build --filter=@settle/contracts
 *   node scripts/email-preview.mjs <dir>
 *
 * No env file and no network: Marks are drawn as plain circles. Each `.dark.html` applies the dark palette always, and
 * each `.html` never does, whatever the viewer's own setting.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { renderNotification } from "../packages/contracts/dist/index.js";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node scripts/email-preview.mjs <dir>");
  process.exit(1);
}

const origins = { app: "https://app.settle.example", site: "https://settle.example" };

const cashout = {
  ngnOut: "566,696.00", ngnNet: "566,696.00", got: "566,696.00", bank: "Kuda", last4: "4821", seconds: "7", amount: "400.00",
  rate: "1,416.74", feePercent: "0.8", fee: "4,533.57", serial: "STL-4Q7K-2291", retryUrl: `${origins.app}/cash-out`,
  startedAt: "2026-11-16T17:02:00.000Z", arrivedAt: "2026-11-16T17:02:07.000Z", returnedAt: "2026-11-16T17:04:00.000Z",
};
const limit = { moved: "200.00", balance: "1,648.50", tier: "1", t1: "200", t2: "2,000", t3: "10,000", idNames: "NIN and BVN", verifyUrl: `${origins.app}/settings/verify` };
const paid = { payer: "Hans Becker", amount: "$400.00", serial: "STL-4Q7K-2291", note: "Logo design", paidAt: "2026-11-16T11:04:00.000Z" };

const statement = {
  month: "2026-10", opening: "1,423.50", paidIn: "2,940.00", paidCount: "9", people: "300.00", cashedOut: "2,500.00", returned: "",
  sent: "314.80", withdrawn: "", fees: "0.25", brought: "", adjustment: "", in: "3,240.00", out: "2,815.05", closing: "1,848.45",
};

/** File name, template, data. */
const samples = [
  ["sign-in-code", "sign_in_code", { code: "482913" }],
  ["step-up-code", "step_up_code", { code: "482913" }],
  ["welcome", "welcome", { username: "ada", name: "Ada" }],
  ["paid", "payment_received", paid],
  ["received", "payment_received", { ...paid, payer: "Tunde", amount: "$60.00", note: "Second shooter, Saturday", via: "send", from: "tunde" }],
  ["sent", "payment_sent", { recipient: "Tunde", username: "tunde", amount: "50.00", fee: "0.05", total: "50.05", note: "Photos", serial: "STL-4Q7K-2291", receipt: "true", instant: "true", sentAt: paid.paidAt }],
  ["cashout-done", "cashout_done", cashout],
  ["cashout-slow", "cashout_slow", cashout],
  ["cashout-returned", "cashout_returned", cashout],
  ["limit-tier-1", "limit_reached", { ...limit, nextTier: "2", nextAsk: "Verify your NIN and BVN" }],
  ["limit-tier-2", "limit_reached", { ...limit, moved: "2,000.00", tier: "2", nextTier: "3", nextAsk: "Add an ID document" }],
  ["limit-no-ask", "limit_reached", { ...limit, moved: "2,000.00", tier: "2", nextTier: "", nextAsk: "" }],
  ["limit-over", "limit_reached", { ...limit, under: "true", moved: "50.00", nextTier: "2", nextAsk: "Verify your NIN and BVN" }],
  ["limit-over-nothing-moved", "limit_reached", { ...limit, under: "true", moved: "0.00", nextTier: "2", nextAsk: "Verify your NIN and BVN" }],
  ["verified", "identity_verified", { username: "ada", tier: "2", dailyUsd: "2,000", nextDailyUsd: "10,000", idName: "NIN and BVN", verifiedAt: "2026-11-16T14:14:00.000Z", url: origins.app }],
  ["being-checked", "verification_review", {}],
  ["refused-document", "verification_review", { refused: "true", refusedKind: "document" }],
  ["refused-id", "verification_review", { refused: "true", refusedKind: "id" }],
  ["refused-pair", "verification_review", { refused: "true", refusedKind: "id_pair", ninLabel: "NIN", bvnLabel: "BVN" }],
  ["contact-changed", "contact_changed", { what: "phone number", masked: "···3017", changedAt: "2026-11-16T20:14:00.000Z", until: "2026-11-17T20:14:00.000Z", token: "sample-token" }],
  ["recovery-complete", "recovery_complete", { until: "2026-11-17T20:14:00.000Z" }],
  ["account-frozen", "account_frozen", {}],
  ["address-added", "withdraw_address_added", { label: "Ledger", address: "0x12…ab34", usableFrom: "2026-11-21T09:05:00.000Z" }],
  ["new-sign-in", "new_sign_in", { device: "Chrome on Android", at: "2026-12-22T20:40:00.000Z", token: "sample-token" }],
  ["new-sign-in-unsure", "new_sign_in", { device: "a new device", at: "2026-12-22T20:40:00.000Z", token: "sample-token" }],
  ["request", "request_received", { requester: "Tunde", amount: "25.00", note: "Prints", url: `${origins.app}/requests` }],
  ["admin-invite", "admin_invite", { inviter: "Ada", role: "Operations", link: `${origins.app}/join#t=sample` }],
  ["statement", "monthly_statement", statement],
  ["statement-adjustment", "monthly_statement", { ...statement, adjustment: "+10.00", closing: "1,858.45" }],
  ["statement-hidden", "monthly_statement", { month: "2026-10", hideAmounts: "true" }],
  // Every row there is, at large figures (a month at the top tier), closing below zero.
  ["statement-long", "monthly_statement", { ...statement, month: "2026-09", opening: "250,000.00", paidIn: "300,000.00", paidCount: "1,204", returned: "10,000.00", withdrawn: "10,000.00", brought: "+10,000.00", adjustment: "\u221210,000.00", closing: "\u221212.50" }],
  // The worst a name or a note can be: long, unbroken, an emoji and markup.
  ["long-text", "payment_received", { ...paid, payer: "W".repeat(200), note: `🎉 <a href="https://evil.example">${"Logo design ".repeat(16)}</a>`, amount: "$1,000,000.00" }],
  // Short words of wide letters are as hard to fit as one long one.
  ["wide-note", "payment_received", { ...paid, payer: "Chukwuemekammm", note: "WWWWWWWWWWWWWW WWWWWWWWWWWWWW" }],
  ["wide-label", "withdraw_address_added", { label: "M".repeat(14), address: "0x12…ab34", usableFrom: "2026-11-21T09:05:00.000Z" }],
  ["anonymous", "payment_received", { amount: "$3.00", serial: "STL-4Q7K-2291", paidAt: paid.paidAt }],
];

/** A Mark is an image on the site: here, a circle in the palette's ink, so the layout is the real one. */
const circle = (ink) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="3.5" fill="${ink}"/></svg>`)}`;
const withMarks = (html) => html.replace(/src="[^"]*\/m\/[^"]*&amp;t=([ld])"/g, (_m, theme) => `src="${circle(theme === "l" ? "#1C1B18" : "#E9ECED")}"`);
const DARK_QUERY = /@media \(prefers-color-scheme:dark\)\{((?:[^{}]+\{[^{}]*\})+)\}/;

const out = resolve(dir);
mkdirSync(out, { recursive: true });
for (const [name, template, data] of samples) {
  const { html, text } = renderNotification(template, data, origins);
  const page = withMarks(html);
  writeFileSync(join(out, `${name}.html`), page.replace(DARK_QUERY, ""));
  writeFileSync(join(out, `${name}.dark.html`), page.replace(DARK_QUERY, "$1"));
  writeFileSync(join(out, `${name}.txt`), text);
}
console.log(`${samples.length} emails, light and dark, in ${out}`);
