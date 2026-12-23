import type { Page } from "@playwright/test";
import postgres from "postgres";
import { BASE_URL, createUser, E2E_DB_URL, expect, lastCode, newContact, newUsername, test } from "./helpers";

/** Set SHOTS_DIR to save the page at phone and laptop widths, light and dark, and as printed. */
const SHOTS = process.env["SHOTS_DIR"];

const HOLDER = "holder:fake:e2e:USDC";
const M = 1_000_000n;

/** The Lagos month `back` months before this one. */
function monthBack(back: number): { month: string; day: (d: number) => string; name: string; last: string } {
  const now = new Date(Date.now() + 3_600_000);
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
  const month = first.toISOString().slice(0, 7);
  const name = first.toLocaleString("en-GB", { month: "long", timeZone: "UTC" });
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return { month, day: (d) => `${month}-${String(d).padStart(2, "0")}T11:00:00Z`, name, last: `${lastDay} ${name}` };
}

/**
 * Signs up, then dates the account back, since a statement is for a month that has ended. Returns the user's id, with
 * the page signed in.
 */
async function oldAccount(page: Page, sql: postgres.Sql): Promise<string> {
  const username = newUsername();
  await createUser(page.request, newContact(), username);
  const since = `${monthBack(3).month}-02T10:00:00Z`;
  const [row] = await sql<{ id: string }[]>`update users set created_at = ${since} where username = ${username} returning id`;
  if (!row) throw new Error("no user");
  return row.id;
}

// The built packages, reached by path as e2e/setup.mjs reaches the migrator: the app has no test dependency on them.
const ledger = async () => ({
  ...(await import("../../../packages/persistence/dist/test/journal.js")),
  ...(await import("../../../packages/domain/dist/index.js")),
});

/** The design's month: it opens at $1,423.50 and closes at $1,848.45. */
async function designMonth(sql: postgres.Sql, userId: string): Promise<void> {
  const l = await ledger();
  const before = monthBack(2);
  const m = monthBack(1);
  await l.depositAt(sql, before.day(10), { userId, amount: 1_423_500_000n });
  for (let day = 1; day <= 8; day++) await l.depositAt(sql, m.day(day), { userId, amount: 300n * M });
  await l.depositAt(sql, m.day(20), { userId, amount: 540n * M });
  await l.depositAt(sql, m.day(21), { userId, amount: 300n * M, fromSettle: true });
  const payoutId = await l.payoutRow(sql, userId, 2_500n * M);
  const cash = { payoutId, userId, amount: 2_500_000_000n as never };
  await l.journalAt(sql, m.day(24), l.payoutReserveEntry(cash));
  await l.journalAt(sql, m.day(25), l.payoutCompleteEntry({ ...cash, holderKey: HOLDER, feeUsd: 20_000_000n as never }));
  const [friend] = await sql<{ id: string }[]>`select id from users where id <> ${userId} limit 1`;
  const transferId = await l.transferRow(sql, userId, "send", friend?.id ?? userId);
  const send = { transferId, userId, holderKey: HOLDER };
  await l.journalAt(sql, m.day(26), l.transferReserveEntry({ transferId, userId, amount: 314_800_000n as never, buffer: 500_000n as never }));
  await l.journalAt(sql, m.day(26), l.transferSentEntry({ ...send, amount: 314_800_000n as never }));
  await l.journalAt(sql, m.day(27), l.transferCompleteEntry({ ...send, buffer: 500_000n as never, actualFee: 250_000n as never }));
}

const rows = (page: Page) =>
  page.locator(".kv > div").evaluateAll((all) => all.map((d) => [...d.children].map((c) => (c as HTMLElement).innerText.replace(/\s+/g, " ").trim()).join(" | ")));
const sideways = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const was = page.viewportSize();
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: width > 1000 ? 900 : 844 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.waitForTimeout(400); // the body and the logo ease between the two themes; photograph them settled
      expect(await sideways(page), `${name} at ${width}`).toBeLessThanOrEqual(0);
      await page.screenshot({ path: `${SHOTS}/${name}-${width}-${scheme}.png`, fullPage: true });
    }
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  if (was) await page.setViewportSize(was);
}

let sql: postgres.Sql;
test.beforeAll(() => {
  sql = postgres(E2E_DB_URL, { max: 2, onnotice: () => {} });
});
test.afterAll(async () => {
  await sql.end();
});

test("a month with movement, and the same month with an adjustment; it prints black on white with nothing to press", async ({ page }) => {
  const userId = await oldAccount(page, sql);
  await designMonth(sql, userId);
  const m = monthBack(1);
  const year = m.month.slice(0, 4);
  await page.goto(`/statements/${m.month}`);
  await expect(page.getByRole("heading", { name: `${m.name} ${year}` })).toBeVisible();
  await expect(page.getByText(`Closing balance, ${m.last}`, { exact: true })).toBeVisible();
  await expect(page.getByTestId("statement-closing")).toHaveText("$1,848.45");
  const designed = [
    `Opening balance 1 ${m.name} | $1,423.50`,
    "Paid to you 9 payments | +2,940.00",
    "From people on Settle | +300.00",
    "Cashed out | −2,500.00",
    "Sent to people | −314.80",
    "Network fees | −0.25",
    `Closing balance ${m.last} | $1,848.45`,
  ];
  expect(await rows(page)).toEqual(designed);
  await expect(page.getByText("Cash-out fees come out of the naira you receive, so they aren't in this list. Months run on Lagos time.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Print or save as PDF" })).toBeVisible();
  // Whose statement it is goes on paper only.
  await expect(page.locator(".st-who")).toBeHidden();
  await shots(page, "statement");

  const l = await ledger();
  await l.journalAt(sql, m.day(27), l.adjustmentEntry({ template: "credit_user", userId, holderKey: HOLDER, amount: 10_000_000n as never }, crypto.randomUUID()));
  await page.reload();
  await expect(page.getByTestId("statement-closing")).toHaveText("$1,858.45");
  expect(await rows(page)).toEqual([...designed.slice(0, 6), "Adjustment Made by Settle | +10.00", `Closing balance ${m.last} | $1,858.45`]);
  await shots(page, "statement-adjustment");

  // Printed, from the dark theme and at a laptop's width, where the menu would be.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ media: "print", colorScheme: "dark" });
  await expect(page.getByRole("button", { name: "Print or save as PDF" })).toBeHidden();
  await expect(page.getByRole("link", { name: "Done" })).toBeHidden();
  await expect(page.getByRole("navigation")).toBeHidden();
  await expect(page.getByRole("button").filter({ visible: true })).toHaveCount(0);
  await expect(page.getByRole("link").filter({ visible: true })).toHaveCount(0);
  await expect(page.locator(".st-who")).toBeVisible();
  const [who] = await sql<{ display_name: string; username: string }[]>`select display_name, username from users where id = ${userId}`;
  await expect(page.locator(".st-who")).toHaveText(`Settle${who?.display_name}, @${who?.username}`, { useInnerText: false });
  // Reduced motion gives no element a transition, or the old colour could still be on the paper.
  expect(await page.evaluate(() => getComputedStyle(document.querySelector(".kv dd") as Element).transitionDuration)).toBe("0s");
  const paper = await page.evaluate(() => [getComputedStyle(document.body).backgroundColor, getComputedStyle(document.querySelector(".kv dd") as Element).color]);
  expect(paper).toEqual(["rgb(255, 255, 255)", "rgb(0, 0, 0)"]);
  if (SHOTS) {
    await page.setViewportSize({ width: 794, height: 1123 });
    await page.screenshot({ path: `${SHOTS}/statement-print.png`, fullPage: true });
    await page.pdf({ path: `${SHOTS}/statement-print.pdf`, format: "A4" });
  }
});

test("money back before its cash-out is posted says a later month, and a rounded row is explained", async ({ page }) => {
  const userId = await oldAccount(page, sql);
  const l = await ledger();
  const m = monthBack(1);
  // Two payments with a fraction of a cent each: cut to cents, one row gets the cent they make together.
  await l.depositAt(sql, m.day(3), { userId, amount: 10_005_000n });
  await l.depositAt(sql, m.day(4), { userId, amount: 20_005_000n, fromSettle: true });
  const payoutId = await l.payoutRow(sql, userId, 5n * M);
  await l.depositAt(sql, m.day(6), { userId, amount: 5n * M, payoutId });
  await page.goto(`/statements/${m.month}`);
  await expect(page.getByTestId("statement-closing")).toHaveText("$35.01");
  // Not posted yet: no month is named.
  expect(await rows(page)).toContain("Cash-out returned | +5.00");
  // Made before the month, and booked as sent after it.
  await sql`update payouts set created_at = ${monthBack(2).day(28)} where id = ${payoutId}`;
  const cash = { payoutId, userId, amount: (5n * M) as never };
  await l.journalAt(sql, monthBack(0).day(1), l.payoutReserveEntry(cash));
  await l.journalAt(sql, monthBack(0).day(1), l.payoutCompleteEntry({ ...cash, holderKey: HOLDER, feeUsd: 0n as never }));
  await page.reload();
  await expect(page.getByTestId("statement-closing")).toHaveText("$35.01");
  expect(await rows(page)).toContain("Cash-out returned From a later month | +5.00");
  await expect(page.getByText("Rows are rounded to the cent so they add up, so one can differ by a cent from Activity.")).toBeVisible();
  await shots(page, "statement-later");
});

test("an empty month shows its rows at nothing", async ({ page }) => {
  await oldAccount(page, sql);
  const m = monthBack(2);
  await page.goto(`/statements/${m.month}`);
  await expect(page.getByTestId("statement-closing")).toHaveText("$0.00");
  expect(await rows(page)).toEqual([
    `Opening balance 1 ${m.name} | $0.00`,
    "Paid to you | 0.00",
    "From people on Settle | 0.00",
    "Cashed out | 0.00",
    "Sent to people | 0.00",
    "Network fees | 0.00",
    `Closing balance ${m.last} | $0.00`,
  ]);
  await shots(page, "statement-empty");
  await page.getByRole("link", { name: "Done" }).click();
  await expect(page).toHaveURL(/\/home$/);
});

test("the statement still shows when the account can't be read: only the printed name is missing", async ({ page }) => {
  await oldAccount(page, sql);
  const m = monthBack(2);
  await page.route("**/api/v1/me", (route) => route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "x" } } }));
  await page.goto(`/statements/${m.month}`);
  await expect(page.getByTestId("statement-closing")).toHaveText("$0.00");
  await page.emulateMedia({ media: "print" });
  await expect(page.locator(".st-who")).toHaveText("Settle", { useInnerText: false });
});

test("this month, a month before the account and a month that is not one are not there", async ({ page }) => {
  await oldAccount(page, sql);
  for (const month of [monthBack(0).month, monthBack(4).month, "2026-13", "october"]) {
    await page.goto(`/statements/${month}`);
    await expect(page.getByRole("heading", { name: "We can't find that page" }), month).toBeVisible();
  }
});

test.describe("signed out", () => {
  /** An account of some months' standing, with nobody signed in on `page`; `signIn` does both steps of the form. */
  async function away(page: Page): Promise<() => Promise<void>> {
    const contact = newContact();
    const username = newUsername();
    const used = await createUser(page.request, contact, username);
    await sql`update users set created_at = ${`${monthBack(3).month}-02T10:00:00Z`} where username = ${username}`;
    await page.context().clearCookies();
    return async () => {
      await page.getByLabel("Email").fill(contact);
      await page.getByRole("button", { name: "Send me a code" }).click();
      await page.getByLabel("6-digit code").fill(await lastCode(page.request, contact, used));
      await page.getByRole("button", { name: "Continue" }).click();
    };
  }

  test("the emailed link opens its statement once signed in", async ({ page }) => {
    const signIn = await away(page);
    const m = monthBack(2);
    await page.goto(`/statements/${m.month}`);
    await expect(page).toHaveURL(`${BASE_URL}/signin?next=/statements/${m.month}`);
    await signIn();
    await expect(page).toHaveURL(`${BASE_URL}/statements/${m.month}`);
    await expect(page.getByTestId("statement-closing")).toHaveText("$0.00");
  });

  test("so does one opened with a session that has ended", async ({ page }) => {
    const signIn = await away(page);
    const m = monthBack(2);
    await page.context().addCookies([{ name: "settle_session", value: "ended", url: BASE_URL }]);
    await page.goto(`/statements/${m.month}`);
    await expect(page).toHaveURL(`${BASE_URL}/signin?next=/statements/${m.month}`);
    await signIn();
    await expect(page).toHaveURL(`${BASE_URL}/statements/${m.month}`);
  });

  test("an address that asks for anywhere else leads to Home", async ({ page }) => {
    const signIn = await away(page);
    await page.goto(`/signin?next=${encodeURIComponent(`//evil.example/statements/${monthBack(2).month}`)}`);
    await signIn();
    await expect(page).toHaveURL(`${BASE_URL}/home`);
  });
});
