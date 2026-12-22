import type { Browser, Page } from "@playwright/test";
import { BASE_URL, createUser, expect, ipHeaders, lastCode, newContact, newUsername, pay, test, SITE_URL } from "./helpers";

const HUNDRED = "100000000";

async function ready(page: Page): Promise<void> {
  await expect
    .poll(async () => ((await (await page.request.get("/api/v1/me")).json()) as { walletStatus: string }).walletStatus)
    .toBe("ready");
}

/** A signed-up person on `page`, with a dollar account that can receive. */
async function person(page: Page): Promise<{ contact: string; used: string; username: string }> {
  const contact = newContact();
  const username = newUsername();
  const used = await createUser(page.request, contact, username);
  await ready(page);
  return { contact, used, username };
}

/** A person on their own browser context. */
async function other(browser: Browser): Promise<{ page: Page; contact: string; used: string; username: string; close: () => Promise<void> }> {
  const context = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const page = await context.newPage();
  const p = await person(page);
  return { page, ...p, close: () => context.close() };
}

test("Ada asks @tunde for $25 for Prints; Tunde sees it under For you, pays it through Send; Ada's request shows Paid and her activity shows From @tunde", async ({ page, browser }) => {
  test.setTimeout(150_000);
  const ada = await person(page);
  const t = await other(browser);
  await pay(t.page, t.username, "Hans Becker", HUNDRED);
  await t.page.goto("/home");
  await expect(t.page.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible({ timeout: 20_000 });

  // Ada asks Tunde: straight to Requests, no link to share.
  await page.goto("/requests/new");
  await page.getByRole("radio", { name: "Ask someone on Settle" }).click();
  await page.getByLabel("Username to ask").fill(t.username);
  await expect(page.getByText("verified. It shows in their requests.")).toBeVisible();
  await page.getByLabel("Amount").fill("25");
  await page.getByLabel("What's it for?").fill("Prints");
  await page.getByRole("button", { name: /^Ask / }).click();
  await expect(page).toHaveURL(/\/requests$/);
  await expect(page.getByRole("button", { name: "Copy link" })).toHaveCount(0);
  const sent = page.getByTestId("sent-request").first();
  await expect(sent).toContainText("Prints");
  await expect(sent).toContainText("Waiting");
  await expect(sent.getByRole("img", { name: "$25.00" })).toBeVisible();
  await expect(page.getByText("Requests also show in your activity on Home. We'll tell you the moment one is paid.")).toBeVisible();

  // Tunde sees it under For you and pays it through Send.
  await t.page.goto("/requests");
  const mine = t.page.getByTestId("for-you-request").filter({ hasText: "Prints" });
  await expect(mine).toBeVisible();
  await expect(mine.getByRole("img", { name: "$25.00" })).toBeVisible();
  await mine.getByRole("link", { name: "Pay" }).click();
  await expect(t.page).toHaveURL(new RegExp(`/send\\?to=${ada.username}&amount=25&note=Prints&request=`));
  await expect(t.page.getByLabel("Amount")).toHaveValue("25");
  await t.page.getByRole("button", { name: "Continue" }).click();
  await expect(t.page.getByRole("heading", { name: "Confirm" })).toBeVisible();
  await t.page.getByRole("button", { name: "Send $25.00" }).click();
  await t.page.getByLabel("6-digit code").fill(await lastCode(t.page.request, t.contact, t.used));
  await t.page.getByRole("button", { name: "Send $25.00" }).click();
  await expect(t.page.getByText(/has it now\.$/)).toBeVisible({ timeout: 90_000 });

  // Ada: the request is Paid, and her activity says From @tunde. Both wait for her side to observe the
  // money arriving (the worker's chain poll), which can come after Tunde's screen says it arrived.
  await page.goto("/requests");
  await expect(async () => {
    await page.reload();
    await expect(page.getByTestId("sent-request").first()).toContainText("Paid", { timeout: 2_000 });
  }).toPass({ timeout: 45_000 });
  await page.goto("/home");
  await expect(page.getByRole("listitem").filter({ hasText: `From @${t.username}` })).toBeVisible({ timeout: 45_000 });

  // Once paid, it is gone from Tunde's For you.
  await t.page.goto("/requests");
  await expect(t.page.getByTestId("for-you-request")).toHaveCount(0);
  await t.close();
});

test("Not now sets a request aside, with nothing to undo", async ({ page, browser }) => {
  await person(page);
  const t = await other(browser);
  const made = await page.request.post("/api/v1/links", { data: { amount: "25000000", note: "Prints", requestFrom: t.username }, headers: { origin: BASE_URL } });
  expect(made.ok()).toBe(true);
  await t.page.goto("/requests");
  const row = t.page.getByTestId("for-you-request").filter({ hasText: "Prints" });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Not now" }).click();
  await expect(t.page.getByRole("status").filter({ hasText: /^You said not now to \S+'s \$25\.00 request\. Nothing was paid\.$/ })).toBeVisible();
  await expect(t.page.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await t.page.reload();
  await expect(t.page.getByTestId("for-you-request")).toHaveCount(0);
  await t.close();
});

test("asking a username nobody has says so", async ({ page }) => {
  await person(page);
  await page.goto("/requests/new");
  await page.getByRole("radio", { name: "Ask someone on Settle" }).click();
  await page.getByLabel("Username to ask").fill("nobodyhere");
  await expect(page.getByText("No one on Settle has that username.")).toBeVisible();
});

test("a link request with 1 day expiry shows on the pay page with the amount locked", async ({ page, browser }) => {
  const ada = await person(page);
  await page.goto("/requests/new");
  await expect(page.getByRole("radio", { name: "Anyone with the link can pay it" })).toHaveAttribute("aria-checked", "true");
  await page.getByLabel("Amount").fill("40");
  await page.getByLabel("What's it for?").fill("Logo");
  await page.getByRole("button", { name: "1 day" }).click();
  await page.getByRole("button", { name: "Create link" }).click();

  const shown = page.getByTestId("created-link");
  const host = new URL(SITE_URL).host;
  await expect(shown).toHaveText(new RegExp(`^${host.replaceAll(".", "\\.")}/${ada.username}/[a-z0-9]+`));
  const path = (await shown.innerText()).trim().slice(host.length);
  await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
  await page.getByRole("link", { name: "Done" }).click();
  await expect(page).toHaveURL(/\/requests$/);
  const row = page.getByTestId("sent-request").first();
  await expect(row).toContainText("Anyone");
  await expect(row).toContainText("Waiting");

  const hans = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const hp = await hans.newPage();
  await hp.goto(path);
  await expect(hp.getByLabel("Amount")).toHaveValue("40.00");
  await expect(hp.getByLabel("Amount")).toHaveAttribute("readonly", "");
  await expect(hp.getByText("For Logo")).toBeVisible();
  const link = (await (await hp.request.get(`/api/v1/public/${ada.username}/links/${path.split("/")[2]}`)).json()) as { expiresAt: string };
  const hours = (new Date(link.expiresAt).getTime() - Date.now()) / 3_600_000;
  expect(hours).toBeGreaterThan(23);
  expect(hours).toBeLessThan(25);
  await hans.close();
});

test("hiding Payments received removes it from Ada's pay page", async ({ page, browser }) => {
  const ada = await person(page);
  const stranger = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const sp = await stranger.newPage();

  await sp.goto(`/${ada.username}`);
  await expect(sp.getByText("You're paying")).toBeVisible();
  await expect(sp.getByText("Verified with their bank")).toBeVisible();
  await expect(sp.getByText("On Settle since")).toBeVisible();
  await expect(sp.getByText("Payments received")).toBeVisible();

  await page.goto("/settings");
  await page.getByRole("link", { name: /^Privacy/ }).click();
  await expect(page.getByRole("heading", { name: "What payers see on your page" })).toBeVisible();
  await expect(page.getByText("Your verified name and username are always shown, so payers know who they're paying.")).toBeVisible();
  await expect(page.getByText("Payers never see your account number, email, phone or balance.")).toBeVisible();
  const count = page.getByRole("switch", { name: "Payments received" });
  await expect(count).toHaveAttribute("aria-checked", "true");
  await count.click();
  await expect(count).toHaveAttribute("aria-checked", "false");
  await expect.poll(async () => ((await (await page.request.get("/api/v1/me/privacy")).json()) as { showPaymentsReceived: boolean }).showPaymentsReceived).toBe(false);

  await sp.reload();
  await expect(sp.getByText("Payments received")).toHaveCount(0);
  await expect(sp.getByText("On Settle since")).toBeVisible();

  // It stays hidden after a reload of Settings.
  await page.reload();
  await expect(page.getByRole("switch", { name: "Payments received" })).toHaveAttribute("aria-checked", "false");
  await stranger.close();
});

test("old link addresses lead to Requests", async ({ page }) => {
  await person(page);
  await page.goto("/links");
  await expect(page).toHaveURL(/\/requests$/);
  await page.goto("/links/new");
  await expect(page).toHaveURL(/\/requests\/new$/);
});

for (const theme of ["light", "dark"] as const) {
  test(`settings and requests screens fit 400px (${theme})`, async ({ browser }) => {
    test.setTimeout(90_000);
    const t = await other(browser);
    const context = await browser.newContext({ viewport: { width: 400, height: 800 }, reducedMotion: "reduce", baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
    await context.addCookies([{ name: "settle_theme", value: theme, url: BASE_URL }]);
    const page = await context.newPage();
    const me = await person(page);
    const long = "Prints, and a much longer note than fits on one line of a phone";
    const made = await page.request.post("/api/v1/links", { data: { amount: "25000000", note: long, requestFrom: t.username }, headers: { origin: BASE_URL } });
    expect(made.ok()).toBe(true);
    const back = await t.page.request.post("/api/v1/links", { data: { amount: "35000000", note: long, requestFrom: me.username }, headers: { origin: BASE_URL } });
    expect(back.ok()).toBe(true);
    const check = async (name: string) => {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${name} scrolls sideways`).toBeLessThanOrEqual(0);
    };
    await page.goto("/settings");
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await check("settings");
    await page.goto("/settings/privacy");
    await expect(page.getByRole("heading", { name: "What payers see on your page" })).toBeVisible();
    await check("privacy");
    await page.goto("/requests/new");
    await expect(page.getByRole("heading", { name: "Request" })).toBeVisible();
    await check("request-new");
    await page.getByRole("radio", { name: "Ask someone on Settle" }).click();
    await check("request-new-ask");
    await page.goto("/requests");
    await expect(page.getByTestId("sent-request").first()).toBeVisible();
    await check("requests");
    await expect(page.getByTestId("for-you-request").first()).toBeVisible();
    await check("requests-for-you");
    await context.close();
    await t.close();
  });
}
