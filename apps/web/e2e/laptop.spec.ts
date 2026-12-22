import type { Locator, Page } from "@playwright/test";
import { BANK, BASE_URL, createUser, expect, ipHeaders, lastCode, newContact, newUsername, pay, test, SITE_URL } from "./helpers";

// Every customer screen on a laptop: nothing scrolls sideways (also at tablet width), steps sit in the middle of the
// window and their button is on screen. Set SHOTS_DIR to save each screen at laptop and phone size.
const SHOTS = process.env["SHOTS_DIR"];
const LAPTOP = { width: 1280, height: 800 };
const TABLET = { width: 768, height: 1024 };
const PHONE = { width: 400, height: 800 };

const sideways = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

async function box(l: Locator): Promise<{ x: number; width: number }> {
  const b = await l.boundingBox();
  if (!b) throw new Error("not on the page");
  return b;
}

/** `step`: the content is centred between the top and bottom of the window. `button`: it can be seen without scrolling. */
async function check(page: Page, name: string, o: { step?: boolean; button?: string } = {}): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  if (o.step) {
    const uneven = () => page.evaluate(() => {
      const kids = [...document.querySelectorAll("main > *")].filter((e) => !e.matches(".app-top") && e.getClientRects().length > 0);
      const top = Math.min(...kids.map((e) => e.getBoundingClientRect().top));
      return Math.abs(top - (window.innerHeight - Math.max(...kids.map((e) => e.getBoundingClientRect().bottom))));
    });
    // Polled: a screen slides in by a few pixels first.
    await expect.poll(uneven, { message: `${name}: how far from centred, in px` }).toBeLessThanOrEqual(2);
  }
  if (o.button) await expect(page.getByRole("main").getByRole("button", { name: o.button, exact: true })).toBeInViewport({ ratio: 1 });
  expect(await sideways(page), `${name} scrolls sideways on a laptop`).toBeLessThanOrEqual(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-laptop.png` });
  await page.setViewportSize(TABLET);
  expect(await sideways(page), `${name} scrolls sideways on a tablet`).toBeLessThanOrEqual(0);
  if (SHOTS) {
    await page.setViewportSize(PHONE);
    await page.waitForTimeout(150); // the new layout's own (motion-reduced) transitions
    await page.screenshot({ path: `${SHOTS}/${name}-phone.png` });
  }
  await page.setViewportSize(LAPTOP);
}

test.use({ viewport: LAPTOP });

// The shared stylesheets (tokens, components) must come first in the built CSS. When they come after the page's, their
// one-class rules win: `.stl-screen` undoes `.app-col`'s column, width and padding on every screen.
test("the shared styles load before the page's, signed out and signed in", async ({ page }) => {
  const column = () => page.locator("main").evaluate((e) => {
    const s = getComputedStyle(e);
    return { display: s.display, maxWidth: s.maxWidth, paddingTop: s.paddingTop };
  });
  const why = "a shared rule is beating the page's: the built CSS has them in the wrong order";
  await page.goto("/signin");
  expect(await column(), why).toEqual({ display: "flex", maxWidth: "none", paddingTop: "96px" });
  await createUser(page.request, newContact(), newUsername());
  await page.goto("/home");
  await expect(page.getByTestId("balance")).toBeVisible();
  expect(await column(), why).toEqual({ display: "flex", maxWidth: "none", paddingTop: "64px" });
});

test("signed out: sign-in and sign-up on a laptop", async ({ page, request }) => {
  await page.goto("/signin");
  await expect(page.getByRole("link", { name: "Back" })).toHaveCount(1); // one way back, not one per layout
  await check(page, "signin", { step: true, button: "Send me a code" });

  await page.goto("/signup");
  const contact = newContact();
  await page.getByLabel("Email").fill(contact);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByLabel("6-digit code").fill(await lastCode(request, contact));
  await check(page, "signup-code", { step: true, button: "Continue" });
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/signup\/bank$/);
  await page.getByLabel("Bank").selectOption({ label: BANK.name });
  await page.getByLabel("Account number").fill(BANK.account);
  await check(page, "signup-bank", { step: true, button: "Check account" });
  await page.getByRole("button", { name: "Check account" }).click();
  await page.getByRole("button", { name: "Yes, that's me" }).click();
  await page.getByLabel("Username").fill(newUsername());
  await expect(page.getByText(/is free/)).toBeVisible();
  await check(page, "signup-username", { step: true, button: "Continue" });

  await page.goto("/recover");
  await expect(page.getByRole("heading").first()).toBeVisible();
  await check(page, "recover");
});

test("signed in: the menu, two-pane Settings, typed amounts and the payment page on a laptop", async ({ page, browser }) => {
  test.setTimeout(150_000);
  const other = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const friend = newUsername();
  await createUser(other.request, newContact(), friend);
  await other.close();

  const username = newUsername();
  await createUser(page.request, newContact(), username);
  const menu = page.getByRole("navigation", { name: "Main" });

  // Before the first payment, Cash out and Send are named but don't open, as on Home.
  await page.goto("/home");
  await expect(page.getByText("Cash out and Send open after your first payment.")).toBeVisible();
  await expect(menu.getByRole("link")).toHaveText(["Home", "Links and requests", "Settings"]);
  await check(page, "home-new");

  await pay(page, username, "Hans Becker", "1648500000");
  await page.reload();
  await expect(page.getByTestId("balance").getByRole("img", { name: "$1,648.50" })).toBeVisible({ timeout: 20_000 });
  const moment = page.getByRole("dialog", { name: "Money arrives" });
  if (await moment.isVisible()) await moment.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "Hans Becker" })).toBeVisible();
  await expect(menu.getByRole("link")).toHaveText(["Home", "Cash out", "Send", "Links and requests", "Settings"]);
  await expect(menu.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
  const activity = await box(page.getByTestId("activity"));
  const balance = await box(page.getByTestId("balance"));
  expect(activity.x).toBeGreaterThan(balance.x + balance.width);
  await check(page, "home");

  await menu.getByRole("link", { name: "Cash out" }).click();
  await expect(page.getByTestId("limit-line")).toBeVisible();
  const amount = page.getByLabel("Amount");
  await expect(amount).toBeFocused();
  await page.keyboard.type("50");
  await check(page, "cash-out", { step: true, button: "Review" });
  await amount.fill("1234567.89"); // the longest amount anyone types still shows whole
  await expect.poll(() => amount.evaluate((e: HTMLInputElement) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
  expect((await box(amount)).width).toBeLessThanOrEqual(460);
  await amount.fill("50");
  await page.keyboard.press("Enter");
  await expect(page.getByText("This rate is held for you")).toBeVisible();
  await check(page, "cash-out-review", { step: true, button: "Confirm cash out" });

  await menu.getByRole("link", { name: "Send" }).click();
  await page.getByLabel("Username").fill(friend);
  await expect(page.getByText("verified.")).toBeVisible();
  await check(page, "send", { step: true });
  await page.getByRole("button", { name: /^Send to / }).click();
  await page.getByLabel("Amount").fill("50");
  await expect(page.getByTestId("limit-line")).toBeVisible();
  await check(page, "send-amount", { step: true, button: "Continue" });

  await menu.getByRole("link", { name: "Links and requests" }).click();
  await expect(page.getByRole("heading", { name: "For you" })).toBeVisible();
  await check(page, "requests");
  await page.getByRole("link", { name: "New request" }).click();
  await page.getByLabel("Amount").fill("250");
  await check(page, "request-new", { step: true, button: "Create link" });

  // Settings: the list and a page together; the menu item and the row are both marked.
  await menu.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  const row = (name: string) => page.locator(".set-list .nrow", { hasText: name });
  await expect(row("Limits")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("main").getByRole("heading", { name: "Limits" })).toBeVisible();
  await expect(page.getByTestId("limits-left")).toBeVisible();
  await check(page, "settings");
  for (const name of ["Verify", "Recovery", "Privacy"]) {
    await row(name).click();
    await expect(page).toHaveURL(new RegExp(`/settings/${name.toLowerCase()}$`));
    await expect(page.getByRole("main").getByRole("heading").first()).toBeVisible();
    await expect(page.getByRole("main").getByText("Loading")).toHaveCount(0);
    await expect(row(name)).toHaveAttribute("aria-current", "page");
    await check(page, `settings-${name.toLowerCase()}`);
  }
  // The same address on a phone is the page alone, and /settings is the list alone.
  await page.setViewportSize(PHONE);
  await expect(page.locator(".set-list")).toBeHidden();
  await page.goto("/settings");
  await expect(page.getByRole("main", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Limits" })).toHaveCount(0);
  await expect(menu).toBeHidden();
  await page.setViewportSize(LAPTOP);

  // The payer's page: who on the left, paying on the right.
  await page.goto(`/${username}?amount=400&note=Logo%20design`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const who = await box(page.locator(".pay-id"));
  const card = await box(page.locator(".payright"));
  expect(card.x).toBeGreaterThan(who.x + who.width);
  await check(page, "pay");
});

test("dark theme: home, settings and the payment page on a laptop", async ({ page, context }) => {
  await context.addCookies([BASE_URL, SITE_URL].map((url) => ({ name: "settle_theme", value: "dark", url })));
  const username = newUsername();
  await createUser(page.request, newContact(), username);
  await page.goto("/settings");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByTestId("limits-left")).toBeVisible();
  await check(page, "settings-dark");
  await page.goto(`/${username}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await check(page, "pay-dark");
});
