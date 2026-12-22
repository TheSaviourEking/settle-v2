import type { Page } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import postgres from "postgres";
import { createUser, expect, ipHeaders, newContact, newUsername, pay, test, BASE_URL, E2E_DB_URL, SITE_URL } from "./helpers";

const FOUR_HUNDRED = "400000000"; // $400.00 in micro-units

/** Signs up through the API on the page's own context, so the page is signed in. */
async function signedIn(page: Page): Promise<string> {
  const username = newUsername();
  await createUser(page.request, newContact(), username);
  return username;
}

test("balance shows $0.00 for a new user", async ({ page }) => {
  const username = await signedIn(page);
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$0.00" })).toBeVisible();
  await expect(page.getByText(`settleme.cash/${username}`)).toBeVisible();
});

test("test-emitted 400 USDC + confirm shows the arrive moment and $400.00", async ({ page }) => {
  const username = await signedIn(page);
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$0.00" })).toBeVisible();

  await pay(page, username, "Hans Becker", FOUR_HUNDRED);

  const moment = page.getByRole("dialog", { name: "Money arrives" });
  await expect(moment).toBeVisible({ timeout: 20_000 });
  await expect(moment.getByText("Hans Becker paid you")).toBeVisible();
  await expect(moment.getByRole("img", { name: "$400.00" }).first()).toBeVisible();
  await expect(moment.getByRole("img", { name: /^Payment mark for STL-[0-9A-Z]{4}-\d{4}$/ })).toBeVisible();
  await expect(moment).toBeFocused();

  await moment.getByRole("button", { name: "Done" }).click();
  await expect(moment).toBeHidden();
  await expect(page.getByTestId("balance").getByRole("img", { name: "$400.00" })).toBeVisible();
  await expect(page.getByTestId("activity").getByText("Hans Becker")).toBeVisible();
});

test("a payment that was already there is not announced again after a reload", async ({ page }) => {
  const username = await signedIn(page);
  await page.goto("/home");
  await pay(page, username, "Hans Becker", FOUR_HUNDRED);
  await expect(page.getByRole("dialog", { name: "Money arrives" })).toBeVisible({ timeout: 20_000 });

  await page.reload();
  await expect(page.getByTestId("balance").getByRole("img", { name: "$400.00" })).toBeVisible();
  await expect(page.getByTestId("activity").getByText("Hans Becker")).toBeVisible();
  await page.waitForTimeout(4_000); // longer than one poll
  await expect(page.getByRole("dialog", { name: "Money arrives" })).toHaveCount(0);
});

test("reduced motion skips the roll and shows the final amount", async ({ page }) => {
  const username = await signedIn(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/home");
  await pay(page, username, "Hans Becker", FOUR_HUNDRED);

  const moment = page.getByRole("dialog", { name: "Money arrives" });
  await expect(moment).toBeVisible({ timeout: 20_000 });
  // No flip, and no column is animating: every digit already rests on its final value.
  await expect(moment.locator(".stl-coin-flip")).toHaveCount(0);
  const durations = await moment.locator(".stl-odc").evaluateAll((els) => els.map((e) => getComputedStyle(e).transitionDuration));
  expect(durations.length).toBeGreaterThan(0);
  // Reduced motion collapses every transition to a hair's breadth (see tokens.css).
  for (const d of durations) expect(parseFloat(d)).toBeLessThan(0.001);
  await expect(moment.getByRole("img", { name: "$400.00" }).first()).toBeVisible();
});

test.describe("with motion allowed", () => {
  test.use({ reducedMotion: "no-preference" });
  test("the coin turns to reveal the payment's Mark", async ({ page }) => {
    const username = await signedIn(page);
    await page.goto("/home");
    await pay(page, username, "Hans Becker", FOUR_HUNDRED);
    const moment = page.getByRole("dialog", { name: "Money arrives" });
    await expect(moment).toBeVisible({ timeout: 20_000 });
    await expect(moment.locator(".stl-coin-flip")).toHaveCount(1);
    await expect(moment.getByRole("img", { name: /^Payment mark for STL-/ })).toBeVisible();
  });
});

test("a payment that matched no intent shows 'Someone' on Home and 'Not stated' on its receipt", async ({ page }) => {
  const username = await signedIn(page);
  await page.goto("/home");
  // The intent is for $400 but $7 arrives: nothing matches, so nobody stated a name.
  await pay(page, username, "Hans Becker", FOUR_HUNDRED, "7000000");
  const moment = page.getByRole("dialog", { name: "Money arrives" });
  await expect(moment).toBeVisible({ timeout: 20_000 });
  await expect(moment.getByText("Someone paid you")).toBeVisible();
  await moment.getByRole("button", { name: "Done" }).click();
  const row = page.getByTestId("activity").locator("li").first();
  await expect(row).toContainText("Someone");
  await row.getByRole("link", { name: /^STL-/ }).click();
  await expect(page).toHaveURL(/\/r\/STL-/);
  await expect(page.getByTestId("receipt-from")).toHaveText("Not stated");
  await expect(page.getByText("As stated by the payer")).toHaveCount(0);
});

test("Home says calmly when the account cannot receive payments yet", async ({ page }) => {
  const username = await signedIn(page);
  await expect
    .poll(async () => ((await (await page.request.get("/api/v1/me")).json()) as { walletStatus: string }).walletStatus)
    .toBe("ready");
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$0.00" })).toBeVisible();
  await expect(page.getByTestId("wallet-notice")).toHaveCount(0);
  const sql = postgres(E2E_DB_URL, { max: 1, onnotice: () => {} });
  try {
    await sql`update users set wallet_status = 'needs_review' where username = ${username}`;
    await page.reload();
    await expect(page.getByTestId("wallet-notice")).toHaveText("We're finishing setting up your account. You can't receive payments just yet.");
    await sql`update users set wallet_status = 'pending' where username = ${username}`;
    await page.reload();
    await expect(page.getByTestId("wallet-notice")).toHaveText("Setting up your account");
    // Home keeps checking, so the notice goes once the account is ready.
    await sql`update users set wallet_status = 'ready' where username = ${username}`;
    await expect(page.getByTestId("wallet-notice")).toHaveCount(0, { timeout: 10_000 });
  } finally {
    await sql.end();
  }
});

test("creating a $400 link shows settleme.cash/ada/<slug>", async ({ page }) => {
  const username = await signedIn(page);
  await page.goto("/requests/new");
  await page.getByLabel("Amount").fill("400");
  await page.getByLabel("What's it for?").fill("Logo design");
  await page.getByRole("button", { name: "7 days" }).click();
  await page.getByRole("button", { name: "Create link" }).click();

  const shown = page.getByTestId("created-link");
  await expect(shown).toHaveText(new RegExp(`^settleme\\.cash/${username}/[a-z0-9]+`));
  await expect(shown).not.toContainText("localhost");

  await page.goto("/requests");
  const row = page.getByTestId("sent-request").first();
  await expect(row).toContainText("Anyone");
  await expect(row.getByRole("img", { name: "$400.00" })).toBeVisible();
  await expect(row).toContainText("Logo design");
  await expect(row).toContainText("Waiting");
  await row.getByRole("button", { name: "Close" }).click();
  await expect(page.getByTestId("sent-request").first()).toContainText("Expired");
});

test("an invalid link says what is wrong", async ({ page }) => {
  await signedIn(page);
  await page.goto("/requests/new");
  await page.getByLabel("Amount").fill("abc");
  await page.getByRole("button", { name: "Create link" }).click();
  await expect(page.getByRole("alert").filter({ hasText: /amount/i })).toBeVisible();
  // The API writes this one.
  // Whole cents only, like every other amount a person types.
  await page.getByLabel("Amount").fill("10.005");
  await page.getByRole("button", { name: "Create link" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Enter the amount like 400 or 400.50." })).toBeVisible();
  await page.getByLabel("Amount").fill("0.5");
  await page.getByRole("button", { name: "Create link" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Amount must be at least $1" })).toBeVisible();
  await expect(page).toHaveURL(/\/requests\/new$/);
});

test("Share opens the page, Copy copies {site host}/{username}, and Save downloads a 1080×1080 PNG", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE_URL });
  const username = await signedIn(page);
  await page.goto("/home");
  const main = page.getByRole("main");
  // One way to share from Home: the action, not a second Share button on the link card.
  await expect(main.getByRole("button", { name: "Share" })).toHaveCount(0);
  await main.getByRole("link", { name: "Share link" }).click();
  await expect(page).toHaveURL(/\/share$/);
  await expect(page.getByRole("heading", { name: "Share your link" })).toBeVisible();

  const host = new URL(SITE_URL).host;
  await expect(page.locator(".sharelk")).toHaveText(`${host}/${username}`);
  await page.getByRole("button", { name: "Copy link" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Link copied" })).toHaveCount(1);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${new URL(SITE_URL).origin}/${username}`);

  await expect(page.locator(".shimgs img")).toHaveCount(2);
  for (const [shape, height] of [["square", 1080], ["story", 1920]] as const) {
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: `Save ${shape} picture` }).click()]);
    expect(download.suggestedFilename()).toBe(`settle-${username}-${shape}.png`);
    const file = readFileSync(await download.path());
    expect(file.toString("latin1", 1, 4)).toBe("PNG");
    expect([file.readUInt32BE(16), file.readUInt32BE(20)]).toEqual([1080, height]);
  }
});

test("Share gives the sheet the square picture and the link, and closing it is not an error", async ({ page }) => {
  await page.addInitScript(() => {
    const shared: unknown[] = [];
    Object.assign(window, { shared });
    Object.assign(navigator, {
      canShare: () => true,
      share: async (data: ShareData) => {
        shared.push({ url: data.url, files: data.files?.map((f) => f.name) });
        throw new DOMException("closed", "AbortError");
      },
    });
  });
  const username = await signedIn(page);
  await page.goto("/share");
  await expect(page.locator(".shimgs img")).toHaveCount(2);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { shared: unknown[] }).shared)).toEqual([{ url: `${new URL(SITE_URL).origin}/${username}`, files: [`settle-${username}-square.png`] }]);
  await expect(page.getByRole("alert").filter({ hasText: /./ })).toHaveCount(0);
});

test("without a share sheet Copy is the main button, and a picture that can't be fetched says so and can be tried again", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "share", { value: undefined }));
  await signedIn(page);
  let broken = true;
  await page.route("**/og/share/*/story**", (route) => (broken ? route.fulfill({ status: 500 }) : route.continue()));
  await page.goto("/share");
  await expect(page.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Copy link" })).toHaveClass(/stl-btn-primary/);
  await expect(page.getByRole("alert").filter({ hasText: "We couldn't get this picture just now." })).toBeVisible();
  broken = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("link", { name: "Save story picture" })).toBeVisible();
});

test("on a laptop the Share page is two columns, the pictures beside the link", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signedIn(page);
  await page.goto("/share");
  await expect(page.locator(".shimgs img")).toHaveCount(2);
  const link = await page.locator(".sharelk").boundingBox();
  const pictures = await page.locator(".shimgs").boundingBox();
  expect(pictures?.x).toBeGreaterThan((link?.x ?? 0) + (link?.width ?? 0));
  // Wide enough to see them: the drawn screen gives the pictures more than half of 960px.
  expect(pictures?.width).toBeGreaterThan(400);
});

test("app pages send a visitor without a session to sign in", async ({ page }) => {
  for (const path of ["/share", "/home", "/requests", "/requests/new", "/settings", "/settings/privacy", "/settings/crypto", "/links"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/signin$/);
  }
});

test("a stale session cookie is turned away by the API, not trusted by the middleware", async ({ page, context }) => {
  await context.addCookies([{ name: "settle_session", value: "not-a-real-token", url: BASE_URL }]);
  await page.goto("/home");
  await expect(page).toHaveURL(/\/signin$/);
});

// Home, links and the arrive moment at phone width in both themes: no sideways scroll, and the Next
// dev indicator is off. Set SHOTS_DIR to also save screenshots.
const SHOTS = process.env["SHOTS_DIR"];
for (const theme of ["light", "dark"] as const) {
  test(`home, links and arrive fit 400px (${theme})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 400, height: 800 }, reducedMotion: "reduce", baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
    await context.addCookies([{ name: "settle_theme", value: theme, url: BASE_URL }]);
    const page = await context.newPage();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    const check = async (name: string) => {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      // devIndicators: false leaves Next's empty 0x0 portal container but no badge.
      const badge = await page.evaluate(() => {
        const root = document.querySelector("nextjs-portal")?.shadowRoot;
        const all = [...(root?.querySelectorAll("[data-nextjs-dev-tools-button], #devtools-indicator") ?? [])];
        return all.filter((e) => e.getBoundingClientRect().width > 0).length;
      });
      expect(badge, "the Next dev indicator is showing").toBe(0);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${name} scrolls sideways`).toBeLessThanOrEqual(0);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${theme}.png`, fullPage: true });
    };

    const username = await signedIn(page);
    await page.goto("/home");
    await expect(page.getByTestId("balance").getByRole("img", { name: "$0.00" })).toBeVisible();
    await check("home-empty");
    await pay(page, username, "Hans Becker", FOUR_HUNDRED);
    const moment = page.getByRole("dialog", { name: "Money arrives" });
    await expect(moment).toBeVisible({ timeout: 20_000 });
    await check("arrive");
    await moment.getByRole("button", { name: "Done" }).click();
    await expect(page.getByTestId("activity").getByText("Hans Becker")).toBeVisible();
    await check("home");
    await page.goto("/requests/new");
    await page.getByLabel("Amount").fill("400");
    await page.getByLabel("What's it for?").fill("Logo design");
    await check("links-new");
    await page.getByRole("button", { name: "Create link" }).click();
    await expect(page.getByTestId("created-link")).toBeVisible();
    await check("links-created");
    await page.goto("/requests");
    await expect(page.getByTestId("sent-request")).toHaveCount(1);
    await check("links");
    await context.close();
  });
}

test("a brand-new user sees Cash out and Send disabled until the first payment", async ({ page }) => {
  await signedIn(page);
  await page.goto("/home");
  await expect(page.getByRole("heading", { name: "Ada Okonkwo" })).toBeVisible();
  await expect(page.getByRole("main").getByRole("button", { name: "Cash out" })).toBeDisabled();
  await expect(page.getByRole("main").getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await expect(page.getByText("Cash out and Send open after your first payment.")).toBeVisible();
});
