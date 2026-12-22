import { BANK, expect, ipHeaders, test, lastCode, newContact, newUsername, BASE_URL, SITE_URL } from "./helpers";

// Every screen at phone width, in both themes: no horizontal scroll. Set SHOTS_DIR to also save screenshots.
const SHOTS = process.env["SHOTS_DIR"];

for (const theme of ["light", "dark"] as const) {
  test(`screens fit 400px without sideways scroll (${theme})`, async ({ browser, request }) => {
    const context = await browser.newContext({ viewport: { width: 400, height: 800 }, reducedMotion: "reduce", baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
    await context.addCookies([BASE_URL, SITE_URL].map((url) => ({ name: "settle_theme", value: theme, url })));
    const page = await context.newPage();
    const contact = newContact();

    const check = async (name: string) => {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${name} scrolls sideways`).toBeLessThanOrEqual(0);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${theme}.png`, fullPage: true });
    };

    await page.goto(SITE_URL);
    await expect(page.getByRole("heading", { name: /^Get paid by anyone, anywhere\./ })).toBeVisible();
    await check("1-welcome");

    await page.goto("/signin");
    await expect(page.getByLabel("Email")).toBeVisible();
    await check("2-signin");

    await page.goto("/signup");
    await page.getByLabel("Email").fill(contact);
    await check("3-signup-email");
    await page.getByRole("button", { name: "Send me a code" }).click();
    await page.getByLabel("6-digit code").fill("000000");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /code/i })).toBeVisible();
    await check("4-signup-code-error");
    await page.getByLabel("6-digit code").fill(await lastCode(request, contact));
    await page.getByRole("button", { name: "Continue" }).click();

    await expect(page).toHaveURL(/\/signup\/bank$/);
    await page.getByLabel("Bank").selectOption({ label: BANK.name });
    await page.getByLabel("Account number").fill(BANK.account);
    await check("5-bank");
    await page.getByRole("button", { name: "Check account" }).click();
    await expect(page.getByText(BANK.holder)).toBeVisible();
    await check("6-bank-confirm");
    await page.getByRole("button", { name: "Yes, that's me" }).click();

    await page.getByLabel("Username").fill(newUsername());
    await expect(page.getByText(/is free/)).toBeVisible();
    await check("7-username");
    await page.getByRole("button", { name: "Continue" }).click();

    await expect(page.getByRole("heading", { name: "Ada Okonkwo" })).toBeVisible();
    await check("8-home");
    await context.close();
  });
}
