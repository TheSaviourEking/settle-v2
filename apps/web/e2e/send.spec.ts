import type { Browser, Page } from "@playwright/test";
import postgres from "postgres";
import { BASE_URL, createUser, E2E_DB_URL, expect, ipHeaders, lastCode, newContact, newUsername, pay, SITE_URL, test } from "./helpers";

const HUNDRED = "100000000";


async function ready(page: Page): Promise<void> {
  await expect
    .poll(async () => ((await (await page.request.get("/api/v1/me")).json()) as { walletStatus: string }).walletStatus)
    .toBe("ready");
}

/** Ada holds $100.00 and is signed in on `page`. */
async function ada(page: Page): Promise<{ contact: string; used: string; username: string }> {
  const contact = newContact();
  const username = newUsername();
  const used = await createUser(page.request, contact, username);
  await pay(page, username, "Hans Becker", HUNDRED);
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible({ timeout: 20_000 });
  return { contact, used, username };
}

/** Tunde, signed in on his own browser context, with a wallet that can receive. Returns his page. */
async function tunde(browser: Browser): Promise<{ page: Page; username: string; close: () => Promise<void> }> {
  const context = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const page = await context.newPage();
  const username = newUsername();
  await createUser(page.request, newContact(), username);
  await ready(page);
  return { page, username, close: () => context.close() };
}

test("Ada sends Tunde $50", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const t = await tunde(browser);
  const a = await ada(page);

  await page.goto("/home");
  await page.getByRole("main").getByRole("link", { name: "Send" }).click();
  await expect(page.getByRole("heading", { name: "Send" })).toBeVisible();
  await page.getByLabel("Username").fill(t.username);
  await expect(page.getByText("verified.")).toBeVisible();
  await page.getByRole("button", { name: /^Send to / }).click();

  await page.getByLabel("Amount").fill("50");
  await page.getByLabel("What's it for?").fill("Photos");
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByRole("heading", { name: "Confirm" })).toBeVisible();
  await expect(page.getByText("Network cost", { exact: true })).toBeVisible();
  await expect(page.getByTestId("network-cost")).toHaveText("$0.10");
  await expect(page.getByTestId("you-pay")).toHaveText("$50.10");
  await expect(page.getByText("Photos", { exact: true })).toBeVisible();
  await expect(page.getByText("In seconds", { exact: true })).toBeVisible();
  expect(await page.content()).not.toMatch(/USDC|0x[0-9a-f]{6}/i);

  await page.getByRole("button", { name: "Send $50.00" }).click();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
  const code = await lastCode(page.request, a.contact, a.used);
  await page.getByLabel("6-digit code").fill(code);
  await page.getByRole("button", { name: "Send $50.00" }).click();

  await expect(page.getByTestId("send-status")).toBeVisible();
  await expect(page.getByText(/has it now\.$/)).toBeVisible({ timeout: 90_000 });
  const serial = (await page.getByTestId("send-serial").textContent())?.trim() ?? "";
  expect(serial).toMatch(/^STL-/);
  await expect(page.getByText("receipt carries the same mark.")).toBeVisible();

  // Ada: $100 - $50 - $0.06.
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$49.94" })).toBeVisible({ timeout: 20_000 });
  const mine = page.getByRole("listitem").filter({ hasText: "Sent to" });
  await expect(mine).toContainText("−");
  await expect(mine.getByRole("link", { name: serial })).toBeVisible();

  // Tunde: $50, and the same serial.
  await t.page.goto("/home");
  await expect(t.page.getByTestId("balance").getByRole("img", { name: "$50.00" })).toBeVisible({ timeout: 30_000 });
  await expect(t.page.getByRole("listitem").filter({ hasText: "From @" }).getByRole("link", { name: serial })).toBeVisible();
  await t.close();
});

test("sending to an unknown username says no one has that username", async ({ page }) => {
  await ada(page);
  await page.goto("/send");
  await page.getByLabel("Username").fill("nobodyhere");
  await expect(page.getByText("No one on Settle has that username.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Send to / })).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const) {
  test(`the send screens fit 400px without sideways scroll (${theme})`, async ({ browser }) => {
    test.setTimeout(90_000);
    const t = await tunde(browser);
    const context = await browser.newContext({ viewport: { width: 400, height: 800 }, reducedMotion: "reduce", baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
    await context.addCookies([{ name: "settle_theme", value: theme, url: BASE_URL }]);
    const page = await context.newPage();
    const a = await ada(page);
    const check = async (name: string) => {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${name} scrolls sideways`).toBeLessThanOrEqual(0);
    };
    await page.goto("/send");
    await page.getByLabel("Username").fill("nobodyhere");
    await expect(page.getByText("No one on Settle has that username.")).toBeVisible();
    await check("pick-unknown");
    await page.getByLabel("Username").fill(t.username);
    await page.getByRole("button", { name: /^Send to / }).click();
    await check("amount");
    await page.getByLabel("Amount").fill("12.50");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByTestId("you-pay")).toBeVisible();
    await check("confirm");
    await page.getByRole("button", { name: "Send $12.50" }).click();
    await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
    await check("code");
    await page.getByLabel("6-digit code").fill(await lastCode(page.request, a.contact, a.used));
    await page.getByRole("button", { name: "Send $12.50" }).click();
    await expect(page.getByTestId("send-status")).toBeVisible();
    await check("done");
    await context.close();
    await t.close();
  });
}

test("a request pre-fills the flow", async ({ page, browser }) => {
  const t = await tunde(browser);
  await ada(page);
  await page.goto(`/send?to=${t.username}&amount=20&note=Lunch`);
  await expect(page.getByLabel("Amount")).toHaveValue("20");
  await expect(page.getByLabel("What's it for?")).toHaveValue("Lunch");
  await t.close();
});

test("a long name is shown whole and fits a 320 px phone, on Send, a request and the pay page", async ({ page, browser }) => {
  const long = "Oluwaseunchukwuemekaadebayoogunlesinwachukwuokonkwo";
  const t = await tunde(browser);
  const sql = postgres(E2E_DB_URL, { max: 1, onnotice: () => {} });
  await sql`update users set display_name = ${long} where username = ${t.username}`;
  await sql.end();
  await ada(page);
  await page.setViewportSize({ width: 320, height: 800 });
  /** Nothing, however deep, reaches past the right edge. */
  const past = () => page.evaluate(() => [...document.querySelectorAll("main *, footer *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 1 || (e.matches("p, button") && e.scrollWidth > e.clientWidth + 1)).map((e) => e.className || e.tagName));

  await page.goto("/send");
  await page.getByLabel("Username").fill(t.username);
  await expect(page.getByRole("button", { name: `Send to ${long}` })).toBeVisible();
  expect(await past()).toEqual([]);

  await page.goto("/requests/new");
  await page.getByRole("radio", { name: "Ask someone on Settle" }).click();
  await page.getByLabel("Username to ask").fill(t.username);
  await expect(page.getByRole("button", { name: `Ask ${long}` })).toBeVisible();
  expect(await past()).toEqual([]);

  await page.goto(`${SITE_URL}/${t.username}`);
  await expect(page.getByText(`Payments to ${long} are checked`)).toBeVisible();
  expect(await past()).toEqual([]);
  await t.close();
});
