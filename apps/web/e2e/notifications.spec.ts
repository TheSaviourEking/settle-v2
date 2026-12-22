import type { Page } from "@playwright/test";
import { createUser, expect, newContact, newUsername, test } from "./helpers";

/** Set SHOTS_DIR to save the page at phone and laptop width, light and dark. */
const SHOTS = process.env["SHOTS_DIR"];

/** Signs up through the API on the page's own context, so the page is signed in. */
async function signedIn(page: Page): Promise<void> {
  await createUser(page.request, newContact(), newUsername());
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
  await expect.poll(() => saved(page)).toEqual({ requests: true, limits: false, statement: true, hideAmounts: false });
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
  await page.unroute("**/api/v1/notifications");
  await main.getByRole("button", { name: "Try again" }).click();
  await expect(toggle(page, "Requests")).toBeChecked();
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
  await main.getByRole("button", { name: "Try again" }).click();
  await expect(toggle(page, "Requests")).not.toBeChecked();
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
    }
  }
});
