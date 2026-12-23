import type { Locator, Page, Request } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import postgres from "postgres";
import { asks, createUser, endpointHere, expect, fakePushService, ipHeaders, lastCode, newContact, newUsername, pay, test, BASE_URL, E2E_DB_URL, SITE_URL } from "./helpers";

const FOUR_HUNDRED = "400000000"; // $400.00 in micro-units
/** Payment links are written with this environment's site. */
const HOST = new URL(SITE_URL).host;
const SITE_ORIGIN = new URL(SITE_URL).origin;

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
  await expect(page.getByText(`${HOST}/${username}`)).toBeVisible();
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

test("creating a $400 link shows {site host}/ada/<slug>", async ({ page }) => {
  const username = await signedIn(page);
  await page.goto("/requests/new");
  await page.getByLabel("Amount").fill("400");
  await page.getByLabel("What's it for?").fill("Logo design");
  await page.getByRole("button", { name: "7 days" }).click();
  await page.getByRole("button", { name: "Create link" }).click();

  const shown = page.getByTestId("created-link");
  await expect(shown).toHaveText(new RegExp(`^${HOST.replaceAll(".", "\\.")}/${username}/[a-z0-9]+`));
  await expect(shown).not.toContainText("settleme.cash");

  await page.goto("/requests");
  const row = page.getByTestId("sent-request").first();
  await expect(row).toContainText("Anyone");
  await expect(row.getByRole("img", { name: "$400.00" })).toBeVisible();
  await expect(row).toContainText("Logo design");
  await expect(row).toContainText("Waiting");
  await row.getByRole("button", { name: "Close" }).click();
  await expect(page.getByTestId("sent-request").first()).toContainText("Expired");
});

test("every copied link, and the payment page, is on this environment's site", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE_URL });
  const username = await signedIn(page);
  const copied = async () => {
    await page.getByRole("button", { name: "Copy link" }).first().click();
    await expect(page.getByRole("status").filter({ hasText: "Link copied" })).toHaveCount(1);
    const text = await page.evaluate(() => navigator.clipboard.readText());
    await page.evaluate(() => navigator.clipboard.writeText(""));
    return text;
  };
  await page.goto("/home");
  expect(await copied()).toBe(`${SITE_ORIGIN}/${username}`);
  await page.goto("/requests/new");
  await page.getByLabel("Amount").fill("400");
  await page.getByRole("button", { name: "Create link" }).click();
  const made = (await page.getByTestId("created-link").textContent()) ?? "";
  const slug = made.split("/").pop();
  expect(made).toBe(`${HOST}/${username}/${slug}`);
  expect(await copied()).toBe(`${SITE_ORIGIN}/${username}/${slug}`);
  await page.goto("/requests");
  await expect(page.getByTestId("sent-request")).toHaveCount(1);
  expect(await copied()).toBe(`${SITE_ORIGIN}/${username}/${slug}`);
  await page.goto(`${SITE_URL}/${username}`);
  await expect(page.locator(".pay-url")).toHaveText(`${HOST}/${username}`);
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

/** A share sheet that records what it was given, or throws an error of the given name. */
async function shareSheet(page: Page, throws?: string): Promise<() => Promise<unknown[]>> {
  await page.addInitScript((name) => {
    const shared: unknown[] = [];
    Object.assign(window, { shared });
    Object.assign(navigator, {
      canShare: () => true,
      share: async (data: ShareData) => {
        shared.push({ url: data.url, files: data.files?.map((f) => f.name) ?? null });
        if (name) throw new DOMException("no", name);
      },
    });
  }, throws);
  return () => page.evaluate(() => (window as unknown as { shared: unknown[] }).shared);
}

test("Share waits for the square picture, without changing size", async ({ page }) => {
  const shared = await shareSheet(page);
  const username = await signedIn(page);
  let release = (): void => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route("**/og/share/*/square**", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/share");
  const share = page.getByRole("button", { name: "Share", exact: true });
  await expect(share).toBeDisabled();
  // The page slides up 6px as it opens, for one frame even with motion reduced: measure once it has settled.
  await page.locator(".app-viewin").first().evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const before = await share.boundingBox();
  release();
  await expect(share).toBeEnabled();
  expect(await share.boundingBox()).toEqual(before);
  await share.click();
  expect(await shared()).toEqual([{ url: `${SITE_ORIGIN}/${username}`, files: [`settle-${username}-square.png`] }]);
});

test("Share never waits more than about five seconds, then gives the link alone", async ({ page }) => {
  const shared = await shareSheet(page);
  const username = await signedIn(page);
  // Never answered.
  await page.route("**/og/share/*/square**", () => {});
  await page.goto("/share");
  const share = page.getByRole("button", { name: "Share", exact: true });
  await expect(share).toBeDisabled();
  await expect(share).toBeEnabled({ timeout: 6_500 });
  await share.click();
  expect(await shared()).toEqual([{ url: `${SITE_ORIGIN}/${username}`, files: null }]);
});

test("a second press while the sheet is open is not an error", async ({ page }) => {
  const shared = await shareSheet(page, "InvalidStateError");
  await signedIn(page);
  await page.goto("/share");
  await expect(page.locator(".shimgs img")).toHaveCount(2);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  expect(await shared()).toHaveLength(1);
  await expect(page.getByText("Sharing didn't open.")).toHaveCount(0);
});

test("a profile that can't be read offers a retry, and no picture is asked for under a guessed version", async ({ page }) => {
  const shared = await shareSheet(page);
  const username = await signedIn(page);
  let broken = true;
  await page.route(`**/api/v1/public/${username}`, (route) => (broken ? route.fulfill({ status: 500 }) : route.continue()));
  const asked: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/og/share/")) asked.push(r.url());
  });
  await page.goto("/share");
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(2);
  expect(asked).toEqual([]);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  expect(await shared()).toEqual([{ url: `${SITE_ORIGIN}/${username}`, files: null }]);
  broken = false;
  await page.getByRole("button", { name: "Try again" }).first().click();
  await expect(page.locator(".shimgs img")).toHaveCount(2);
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

// The card on Home that offers notifications after the first payment.

const card = (page: Page) => page.getByRole("region", { name: "Know the moment you're paid" });
/** Present at all, shown or only holding its place. */
const anyCard = (page: Page) => page.locator(".nudge");
const turnOn = (page: Page) => card(page).getByRole("button", { name: "Turn on" });
const notNow = (page: Page) => card(page).getByRole("button", { name: "Not now" });
const registered = async (page: Page): Promise<number> => ((await (await page.request.get("/api/v1/notifications")).json()) as { pushHere: string[] }).pushHere.length;

/** Pays the person signed in, and waits until it has been credited. */
async function paid(page: Page, username: string): Promise<void> {
  await pay(page, username, "Hans Becker", FOUR_HUNDRED);
  await expect.poll(async () => ((await (await page.request.get("/api/v1/activity")).json()) as { items: unknown[] }).items.length, { timeout: 20_000 }).toBe(1);
}

const SETTINGS = "**/api/v1/notifications";
const ACTIVITY = /\/api\/v1\/activity(\?|$)/;
const row = (page: Page) => page.getByTestId("activity").getByText("Hans Becker");
const box = (locator: Locator) => locator.boundingBox();

/**
 * Opens Home with the settings answered before it draws: the card is offered on a visit only when the answer is in by
 * then. The activity is held until the answer (or its failure) has reached the browser.
 */
async function openHome(page: Page, how: "requestfinished" | "requestfailed" = "requestfinished"): Promise<void> {
  const isSettings = (r: Request) => r.url().endsWith("/api/v1/notifications");
  const answered = how === "requestfinished" ? page.waitForEvent("requestfinished", isSettings) : page.waitForEvent("requestfailed", isSettings);
  await page.route(ACTIVITY, async (route) => {
    await answered;
    await route.continue();
  });
  await page.goto("/home");
  await expect(row(page)).toBeVisible();
  await page.unroute(ACTIVITY);
}

/** Home, opened by a person who has been paid. */
async function paidHome(page: Page): Promise<string> {
  const username = await signedIn(page);
  await paid(page, username);
  await openHome(page);
  return username;
}

/** The same where the browser alone rules the card out, so the settings are never asked for. */
async function paidHomeUnasked(page: Page): Promise<void> {
  await paid(page, await signedIn(page));
  await page.goto("/home");
  await expect(row(page)).toBeVisible();
}

/** Leaves Home and comes back by the menu, without loading the page again. */
async function leave(page: Page): Promise<void> {
  await page.locator(".rail nav").getByRole("link", { name: "Links and requests" }).click();
  await expect(page).toHaveURL(/\/requests$/);
}
async function comeBack(page: Page): Promise<void> {
  await page.locator(".rail nav").getByRole("link", { name: "Home" }).click();
  await expect(row(page)).toBeVisible();
}

/** Holds every settings read until released. `answered` resolves once the browser has had one and drawn again. */
async function holdSettings(page: Page, change?: object): Promise<{ release: () => Promise<void> }> {
  let open = (): void => {};
  const held = new Promise<void>((done) => (open = done));
  await page.route(SETTINGS, async (route) => {
    await held;
    const response = await route.fetch();
    await route.fulfill(change ? { response, json: { ...((await response.json()) as object), ...change } } : { response });
  });
  return {
    release: async () => {
      const finished = page.waitForEvent("requestfinished", (r) => r.url().endsWith("/api/v1/notifications"));
      open();
      await finished;
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      await page.unroute(SETTINGS);
    },
  };
}

/** The page slides up as it opens: measure once it has settled. */
const settled = (page: Page) => page.locator(".app-viewin").first().evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));

test("the card shows after the first payment and not before", async ({ page }) => {
  await fakePushService(page.context());
  const username = await signedIn(page);
  const read = page.waitForResponse("**/api/v1/notifications");
  await page.goto("/home");
  await (await read).finished();
  await expect(page.getByTestId("balance").getByRole("img", { name: "$0.00" })).toBeVisible();
  await expect(anyCard(page)).toHaveCount(0);

  await settled(page);
  // The balance and the buttons. (The line under them goes with the first payment, card or no card.)
  const above = async () => [await box(page.getByTestId("balance")), await box(page.locator(".co-acts"))];
  const before = await above();
  // Whether the arrive moment was covering the page when the card went in.
  await page.evaluate(() => {
    new MutationObserver((_, seen) => {
      if (!document.querySelector(".nudge")) return;
      seen.disconnect();
      requestAnimationFrame(() => Object.assign(window, { underCover: document.querySelector('[role="dialog"]') !== null }));
    }).observe(document.body, { childList: true, subtree: true });
  });
  await pay(page, username, "Hans Becker", FOUR_HUNDRED);
  const moment = page.getByRole("dialog", { name: "Money arrives" });
  await expect(moment).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => page.evaluate(() => (window as { underCover?: boolean }).underCover)).toBe(true);
  await moment.getByRole("button", { name: "Done" }).click();
  await expect(card(page)).toBeVisible();
  // What a finger could be on above the new row has not moved.
  expect(await above()).toEqual(before);
  await expect(card(page)).toContainText("Get a notification on this device when money arrives.");

  // Nothing is asked or subscribed until the press.
  expect(await asks(page)).toBe(0);
  expect(await endpointHere(page)).toBeNull();
  await turnOn(page).focus();
  await page.keyboard.press("Enter");
  const done = card(page).getByRole("status");
  await expect(done).toHaveText("Notifications are on for this device.");
  await expect(card(page).getByRole("button")).toHaveCount(0);
  // The buttons are gone: the keyboard is left on what replaced them, not on the page's body.
  await expect(card(page)).toBeFocused();
  expect(await asks(page)).toBe(1);
  expect(await registered(page)).toBe(1);

  await page.reload();
  await expect(row(page)).toBeVisible();
  await expect(anyCard(page)).toHaveCount(0);
});

test("Not now hides it for good on this browser", async ({ page }) => {
  await fakePushService(page.context());
  const contact = newContact();
  const username = newUsername();
  await createUser(page.request, contact, username);
  await paid(page, username);
  await openHome(page);
  await notNow(page).focus();
  const told = page.waitForResponse("**/settings/push-card");
  await page.keyboard.press("Enter");
  await expect(anyCard(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Activity" })).toBeFocused();
  expect(await asks(page)).toBe(0);
  // The server sets the cookie: one written by the page lasts only seven days in Safari.
  const answer = await told;
  expect(answer.status()).toBe(204);
  expect(await answer.headerValue("set-cookie")).toBe("settle_push_card=no; Path=/; Max-Age=34560000; SameSite=Lax");
  await page.reload();
  await expect(page.getByTestId("activity").getByText("Hans Becker")).toBeVisible();
  await expect(anyCard(page)).toHaveCount(0);

  // It holds no name, id or contact.
  const kept = (await page.context().cookies()).find((c) => c.name === "settle_push_card");
  expect(kept).toMatchObject({ value: "no", domain: new URL(BASE_URL).hostname, httpOnly: false, sameSite: "Lax" });
  expect(kept?.expires).toBeGreaterThan(Date.now() / 1000 + 300 * 24 * 60 * 60);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("settle");

  // Signing out clears what the site stored in this browser; the choice about this browser stays.
  expect((await page.request.post("/api/v1/auth/signout", { headers: { origin: BASE_URL } })).ok()).toBe(true);
  await page.evaluate(() => localStorage.clear());
  const second = { contact: newContact(), username: newUsername() };
  await createUser(page.request, second.contact, second.username);
  await paid(page, second.username);
  await page.goto("/home");
  await expect(page.getByTestId("activity").getByText("Hans Becker")).toBeVisible();
  await expect(anyCard(page)).toHaveCount(0);
});

test("it never shows when permission is already granted or blocked, or push is unsupported", async ({ browser }) => {
  const cases: [string, () => void][] = [
    ["granted", () => Object.defineProperty(Notification, "permission", { configurable: true, get: () => "granted" })],
    ["blocked", () => Object.defineProperty(Notification, "permission", { configurable: true, get: () => "denied" })],
    ["unsupported", () => void delete (window as { PushManager?: unknown }).PushManager],
  ];
  for (const [name, arrange] of cases) {
    const context = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders(), reducedMotion: "reduce" });
    await fakePushService(context);
    await context.addInitScript(arrange);
    const page = await context.newPage();
    await paidHomeUnasked(page);
    await expect(anyCard(page), name).toHaveCount(0);
    await context.close();
  }
});

test("it never shows in an iPhone browser tab", async ({ browser }) => {
  const context = await browser.newContext({
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    baseURL: BASE_URL,
    extraHTTPHeaders: ipHeaders(),
    reducedMotion: "reduce",
  });
  await fakePushService(context);
  const page = await context.newPage();
  await paidHomeUnasked(page);
  await expect(anyCard(page)).toHaveCount(0);
  await context.close();
});

test("Not now holds for the visit when the server can't be told", async ({ page }) => {
  await fakePushService(page.context());
  await paidHome(page);
  await page.route("**/settings/push-card", (route) => route.abort());
  await notNow(page).click();
  await expect(anyCard(page)).toHaveCount(0);
  await leave(page);
  await comeBack(page);
  await expect(anyCard(page)).toHaveCount(0);
  expect((await page.context().cookies()).map((c) => c.name)).not.toContain("settle_push_card");
});

test("Not now works while the browser's question is unanswered, and a later yes turns nothing on", async ({ page }) => {
  await fakePushService(page.context());
  await page.addInitScript(() => {
    let permission = "default";
    Object.defineProperty(Notification, "permission", { configurable: true, get: () => permission });
    Notification.requestPermission = () => new Promise((done) => Object.assign(window, { answer: (a: NotificationPermission) => done((permission = a) as NotificationPermission) }));
  });
  await paidHome(page);
  await turnOn(page).click();
  await expect(turnOn(page)).toHaveAttribute("aria-busy", "true");
  await notNow(page).click();
  await expect(anyCard(page)).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { answer: (a: string) => void }).answer("granted"));
  await page.waitForTimeout(1_000);
  expect(await endpointHere(page)).toBeNull();
  expect(await registered(page)).toBe(0);
  await expect(anyCard(page)).toHaveCount(0);
});

test("a Not now pressed in another tab also means a later yes turns nothing on", async ({ page }) => {
  await fakePushService(page.context());
  await page.addInitScript(() => {
    let permission = "default";
    Object.defineProperty(Notification, "permission", { configurable: true, get: () => permission });
    Notification.requestPermission = () => new Promise((done) => Object.assign(window, { answer: (a: NotificationPermission) => done((permission = a) as NotificationPermission) }));
  });
  await paidHome(page);
  await turnOn(page).click();
  await expect(turnOn(page)).toHaveAttribute("aria-busy", "true");
  // What the other tab's press leaves behind.
  await page.context().addCookies([{ name: "settle_push_card", value: "no", url: BASE_URL }]);
  await page.evaluate(() => (window as unknown as { answer: (a: string) => void }).answer("granted"));
  await page.waitForTimeout(1_000);
  expect(await endpointHere(page)).toBeNull();
  expect(await registered(page)).toBe(0);
});

test("any activity row brings the card, money out as well", async ({ page }) => {
  await fakePushService(page.context());
  const username = await signedIn(page);
  await paid(page, username);
  // The one row, as if it had gone out.
  await page.route(ACTIVITY, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { items: Record<string, unknown>[] };
    await route.fulfill({ response, json: { ...body, items: body.items.map((i) => ({ ...i, kind: "sent", label: "Sent to @tunde", payerName: null, status: "done" })) } });
  });
  const answered = page.waitForEvent("requestfinished", (r) => r.url().endsWith("/api/v1/notifications"));
  await page.goto("/home");
  await answered;
  // The answer may come after the first draw, when no card goes in: the next visit has it from the start.
  await leave(page);
  await page.locator(".rail nav").getByRole("link", { name: "Home" }).click();
  await expect(page.getByTestId("activity").getByText("Sent to @tunde")).toBeVisible();
  await expect(card(page)).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("it never shows where push isn't set up, or when the settings can't be read", async ({ page }) => {
  await fakePushService(page.context());
  await page.route(SETTINGS, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...((await response.json()) as object), pushKey: null, pushOwner: null } });
  });
  await paidHome(page);
  await expect(anyCard(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: "wait" });
  await page.route(SETTINGS, (route) => route.abort());
  await openHome(page, "requestfailed");
  await expect(anyCard(page)).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
});

test("with no push key and a late answer, the activity never moves, on a first load or coming back", async ({ page }) => {
  await fakePushService(page.context());
  const username = await signedIn(page);
  await paid(page, username);
  for (const visit of ["first load", "coming back"]) {
    const settings = await holdSettings(page, { pushKey: null, pushOwner: null });
    if (visit === "first load") {
      await page.goto("/home");
      await expect(row(page)).toBeVisible();
    } else {
      await leave(page);
      await comeBack(page);
    }
    await settled(page);
    const before = await box(row(page));
    await settings.release();
    expect(await box(row(page)), visit).toEqual(before);
    await expect(anyCard(page), visit).toHaveCount(0);
  }
});

test("an answer that comes after Home has drawn is kept for the next visit", async ({ page }) => {
  await fakePushService(page.context());
  const username = await signedIn(page);
  await paid(page, username);
  const settings = await holdSettings(page);
  await page.goto("/home");
  // Home doesn't wait, and no place is kept.
  await expect(row(page)).toBeVisible();
  await expect(anyCard(page)).toHaveCount(0);
  await settled(page);
  const before = await box(row(page));
  await settings.release();
  expect(await box(row(page))).toEqual(before);
  await expect(anyCard(page)).toHaveCount(0);

  // Coming back, it is there from the start, though the read made then has not been answered.
  await leave(page);
  await holdSettings(page);
  await comeBack(page);
  await expect(card(page)).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a second person in the same tab doesn't get the first one's answer", async ({ page, browser }) => {
  await fakePushService(page.context());
  await paidHome(page);
  await expect(card(page)).toBeVisible();
  await page.evaluate(() => Object.assign(window, { sameTab: true }));

  const other = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const theirs = await other.newPage();
  const contact = newContact();
  const username = newUsername();
  const used = await createUser(theirs.request, contact, username);
  await paid(theirs, username);
  await other.close();

  // The first person's session ends, and the tab goes to sign in by itself.
  await page.context().clearCookies({ name: "settle_session" });
  await expect(page).toHaveURL(/\/signin$/);
  await holdSettings(page);
  await page.getByLabel("Email").fill(contact);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByLabel("6-digit code").fill(await lastCode(page.request, contact, used));
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByRole("heading", { name: "Ada Okonkwo" })).toBeVisible();
  await expect(row(page)).toBeVisible();
  expect(await page.evaluate(() => (window as { sameTab?: boolean }).sameTab)).toBe(true);
  await expect(anyCard(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a question that is dismissed or refused, or a save that fails, is never called on", async ({ browser }) => {
  for (const [answer, says] of [
    ["default", "Notifications weren't turned on."],
    ["denied", "Notifications are blocked in this browser. You can allow them in your browser's settings."],
    ["unsaved", "Notifications weren't turned on. We couldn't reach Settle."],
  ] as const) {
    const context = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders(), reducedMotion: "reduce" });
    await fakePushService(context);
    if (answer !== "unsaved") {
      await context.addInitScript((result) => {
        let permission = "default";
        Object.defineProperty(Notification, "permission", { configurable: true, get: () => permission });
        Notification.requestPermission = async () => (permission = result) as NotificationPermission;
      }, answer);
    }
    const page = await context.newPage();
    await paidHome(page);
    if (answer === "unsaved") await page.route("**/api/v1/notifications/push", (route) => route.abort());
    await turnOn(page).click();
    await expect(card(page).getByRole("status"), answer).toContainText(says);
    await expect(card(page)).not.toContainText("Notifications are on");
    expect(await registered(page)).toBe(0);
    expect(await endpointHere(page)).toBeNull();
    if (answer === "denied") {
      await expect(turnOn(page)).toHaveCount(0);
      await card(page).getByRole("button", { name: "Close" }).click();
      await expect(anyCard(page)).toHaveCount(0);
    } else {
      // It can be tried again from here.
      await expect(turnOn(page)).toBeVisible();
      await expect(turnOn(page)).toBeFocused();
    }
    await context.close();
  }
});

// Set SHOTS_DIR to also save screenshots.
test("Home with the card fits 320, 390 and 1440 with a long name, light and dark", async ({ page }) => {
  await fakePushService(page.context());
  const username = await signedIn(page);
  await paid(page, username);
  const sql = postgres(E2E_DB_URL, { max: 1, onnotice: () => {} });
  try {
    await sql`update users set display_name = 'Oluwaseunfunmilayo Adebayo-Ogunleyebamidele' where username = ${username}`;
  } finally {
    await sql.end();
  }
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: width > 1000 ? 900 : 844 });
      await openHome(page);
      await expect(card(page)).toBeVisible();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${scheme} at ${width}`).toBeLessThanOrEqual(0);
      // The shared button rule would stretch and heighten it.
      expect((await turnOn(page).boundingBox())?.height).toBe(44);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/home-card-${width}-${scheme}.png`, fullPage: true });
    }
  }
});
