import type { Page } from "@playwright/test";
import { createUser, expect, newContact, newUsername, test } from "./helpers";

/** Set SHOTS_DIR to save the page and its failure states at phone and laptop width, light and dark. */
const SHOTS = process.env["SHOTS_DIR"];

/** Signs up through the API on the page's own context, so the page is signed in. */
async function signedIn(page: Page, contact: string = newContact()): Promise<void> {
  await createUser(page.request, contact, newUsername());
}
const newPhone = (): string => `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
const NO_EMAIL = "These go to your email, and your account doesn't have one yet. Some security notices still come by text message.";
/** Every read and save fails; a save may or may not have reached the API first. */
const ROUTE = "**/api/v1/notifications";

async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const was = page.viewportSize();
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width > 1000 ? 900 : 844 });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: `${SHOTS}/${name}-${width}-${scheme}.png` });
    }
  }
  if (was) await page.setViewportSize(was);
}

const toggle = (page: Page, name: string) => page.getByRole("switch", { name, exact: true });
const sideways = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const saved = async (page: Page) => (await page.request.get("/api/v1/notifications")).json();

test("opens from Settings; money and security are locked on; a switch is saved and stays", async ({ page }) => {
  await signedIn(page);
  await page.goto("/settings");
  await page.getByRole("link", { name: /Notifications/ }).click();
  await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();

  for (const name of ["Money", "Security"]) {
    await expect(toggle(page, name)).toBeChecked();
    await expect(toggle(page, name)).toBeDisabled();
  }
  for (const name of ["Requests", "Limits", "Monthly statement"]) await expect(toggle(page, name)).toBeChecked();
  // Push is not built yet, so nothing on the page offers it.
  await expect(page.getByRole("switch")).toHaveCount(5);
  await expect(page.getByText("When you reach your daily limit, or something would go over it.")).toBeVisible();

  // By keyboard: the switch keeps focus while it saves, so Space twice goes off and on again.
  await toggle(page, "Requests").focus();
  await page.keyboard.press("Space");
  await expect(toggle(page, "Requests")).not.toBeChecked();
  await expect(toggle(page, "Requests")).toHaveAttribute("aria-busy", "false");
  await expect(toggle(page, "Requests")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(toggle(page, "Requests")).toBeChecked();

  await toggle(page, "Limits").click();
  await expect(toggle(page, "Limits")).not.toBeChecked();
  await expect.poll(() => saved(page)).toEqual({ requests: true, limits: false, statement: true, hideAmounts: false, hasEmail: true });
  await page.reload();
  await expect(toggle(page, "Limits")).not.toBeChecked();
  await expect(toggle(page, "Requests")).toBeChecked();
});

test("a load that fails says so and can be retried", async ({ page }) => {
  await signedIn(page);
  await page.route("**/api/v1/notifications", (route) => route.abort());
  await page.goto("/settings/notifications");
  const main = page.getByRole("main");
  await expect(main.getByRole("alert")).toContainText("We couldn't reach Settle.");
  await expect(main.getByRole("switch")).toHaveCount(0);
  // By keyboard: while it keeps failing the button stays, with the focus.
  const retry = main.getByRole("button", { name: "Try again" });
  await retry.focus();
  const again = page.waitForEvent("requestfailed");
  await page.keyboard.press("Enter");
  await again;
  await expect(retry).toBeFocused();
  await page.unroute("**/api/v1/notifications");
  await page.keyboard.press("Enter");
  await expect(toggle(page, "Requests")).toBeChecked();
  await expect(toggle(page, "Requests")).toBeFocused();
  await expect(main.getByRole("alert")).toHaveCount(0);
});

test("a change that isn't saved doesn't move the switch, and can be retried", async ({ page }) => {
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(toggle(page, "Requests")).toBeChecked();
  await page.route("**/api/v1/notifications", (route) => (route.request().method() === "PATCH" ? route.abort() : route.continue()));
  await toggle(page, "Requests").click();
  const main = page.getByRole("main");
  await expect(main.getByRole("alert")).toContainText("Requests wasn't saved.");
  await expect(toggle(page, "Requests")).toBeChecked();
  await page.unroute("**/api/v1/notifications");
  await main.getByRole("button", { name: "Try again" }).focus();
  await page.keyboard.press("Enter");
  await expect(toggle(page, "Requests")).not.toBeChecked();
  await expect(toggle(page, "Requests")).toBeFocused();
  await expect(main.getByRole("alert")).toHaveCount(0);
});

test("a change that was saved but never answered is shown as saved", async ({ page }) => {
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(toggle(page, "Limits")).toBeChecked();
  // The request reaches the API; only the answer is lost.
  await page.route("**/api/v1/notifications", async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    await route.fetch();
    await route.abort();
  });
  await toggle(page, "Limits").click();
  await expect(toggle(page, "Limits")).not.toBeChecked();
  await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
});

test("when neither the save nor the check is answered, it claims nothing and shows no switch", async ({ page }) => {
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(toggle(page, "Requests")).toBeChecked();
  // The save reaches the API; its answer and the read that follows are both lost.
  await page.route(ROUTE, async (route) => {
    if (route.request().method() === "PATCH") await route.fetch();
    await route.abort();
  });
  await toggle(page, "Requests").click();
  const main = page.getByRole("main");
  await expect(main.getByRole("alert")).toHaveText("We couldn't check whether Requests was saved. Reload your settings to see.");
  await expect(main.getByText("wasn't saved")).toHaveCount(0);
  await expect(main.getByRole("switch")).toHaveCount(0);
  const reload = main.getByRole("button", { name: "Reload settings" });
  await expect(reload).toBeFocused();
  await shots(page, "notify-unknown");
  // A reload that also fails changes nothing, and keeps the focus.
  const failed = page.waitForEvent("requestfailed");
  await page.keyboard.press("Enter");
  await failed;
  await expect(reload).toBeFocused();
  await page.unroute(ROUTE);
  await page.keyboard.press("Enter");
  await expect(toggle(page, "Requests")).not.toBeChecked();
  await expect(toggle(page, "Requests")).toBeFocused();
  await expect(main.getByRole("alert")).toHaveCount(0);
});

test("a save that hangs shows that it is waiting, then ends without claiming either way", async ({ page }) => {
  await signedIn(page);
  await page.goto("/settings/notifications");
  await expect(toggle(page, "Requests")).toBeChecked();
  await page.route(ROUTE, (route) => (route.request().method() === "PATCH" ? undefined : route.continue()));
  await toggle(page, "Requests").click();
  const main = page.getByRole("main");
  await expect(main.getByRole("status")).toHaveText("Saving");
  // Every switch says it is waiting, not only the one pressed.
  for (const name of ["Requests", "Limits", "Monthly statement"]) await expect(toggle(page, name)).toHaveCSS("cursor", "progress");
  await expect(main.getByRole("alert")).toHaveText("We couldn't check whether Requests was saved. Reload your settings to see.", { timeout: 20_000 });
  await expect(main.getByRole("switch")).toHaveCount(0);
});

test("an account with no email is told these don't reach it", async ({ page }) => {
  await signedIn(page, newPhone());
  await page.goto("/settings/notifications");
  await expect(page.getByRole("main").getByText(NO_EMAIL)).toBeVisible();
  await shots(page, "notify-no-email");
});

test("fits 320 px, a phone and a laptop, light and dark", async ({ page }) => {
  await signedIn(page);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: width > 1000 ? 900 : 844 });
      await page.goto("/settings/notifications");
      await expect(toggle(page, "Monthly statement")).toBeInViewport();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      expect(await sideways(page), `${scheme} at ${width}`).toBeLessThanOrEqual(0);
      if (SHOTS && width !== 320) await page.screenshot({ path: `${SHOTS}/notify-${width}-${scheme}.png` });
      await expect(page.getByText("your account doesn't have one yet")).toHaveCount(0);
    }
  }
});
