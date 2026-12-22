import type { APIRequestContext, Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { createUser, expect, ipHeaders, newContact, newUsername, test, BASE_URL, SITE_URL } from "./helpers";

const FOUR_HUNDRED = "400000000"; // $400.00 in micro-units
const CRYPTO_WORDS = /USDC|chain|wallet|gas|hash|blockchain|token/i;
const DISCLOSURE = "Paying from a crypto wallet?";

interface Owner {
  username: string;
  contact: string;
  displayName: string;
}

/** A signed-up user whose dollar wallet is ready, as the owner (the request context holds their session). */
async function owner(request: APIRequestContext): Promise<Owner> {
  const username = newUsername();
  const contact = newContact();
  await createUser(request, contact, username);
  await expect
    .poll(async () => ((await (await request.get("/api/v1/me")).json()) as { walletStatus: string }).walletStatus)
    .toBe("ready");
  const me = (await (await request.get("/api/v1/me")).json()) as { displayName: string };
  return { username, contact, displayName: me.displayName };
}

async function makeLink(request: APIRequestContext, data: { amount?: string; note?: string }): Promise<{ id: string; slug: string }> {
  const res = await request.post("/api/v1/links", { data, headers: { origin: BASE_URL } });
  expect(res.ok()).toBe(true);
  return (await res.json()) as { id: string; slug: string };
}

/** Text the page shows, minus the one label that is allowed to carry a crypto word before the disclosure opens. */
const visibleText = async (page: Page): Promise<string> => ((await page.locator("body").innerText()).split(DISCLOSURE).join(""));

/** Emits the payer's transfer to the address the page showed, confirms it, and tells the indexer hook. */
async function land(request: APIRequestContext, to: string, amount: string): Promise<void> {
  const emitted = await request.post("/api/v1/_test/chain/emit", { data: { to, amount } });
  expect(emitted.ok()).toBe(true);
  const { txHash } = (await emitted.json()) as { txHash: string };
  expect((await request.post("/api/v1/_test/chain/confirm", { data: { txHash, n: 12 } })).ok()).toBe(true);
  const hook = await request.post("/api/v1/hooks/chain", {
    data: { chain: "base", txHash },
    headers: { "x-settle-hook": "e2e-chain-hook-secret-0123456789" },
  });
  expect(hook.ok()).toBe(true);
}

test("stranger sees name, mark and no bank number or email", async ({ browser, request }) => {
  const ada = await owner(request);
  // No client JavaScript: the profile is in the server-rendered HTML.
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const page = await context.newPage();
  await page.goto(`/${ada.username}`);

  await expect(page.getByRole("heading", { name: ada.displayName })).toBeVisible();
  await expect(page.getByText("You're paying")).toBeVisible();
  await expect(page.getByText("@" + ada.username, { exact: true })).toBeVisible();
  await expect(page.getByText("Verified with their bank")).toBeVisible();
  await expect(page.getByText("On Settle since")).toBeVisible();
  await expect(page.getByText(/^[A-Z][a-z]+ \d{4}$/)).toBeVisible();
  await expect(page.getByText("Payments received")).toBeVisible();
  await expect(page.getByTestId("owner-mark").locator("svg")).toBeVisible();
  await expect(page.getByLabel("Your name")).toBeVisible();

  const html = await page.content();
  for (const secret of ["0123456789", "GTBank", ada.contact, "example.com", "ADA OKONKWO"]) {
    expect(html, `page leaks ${secret}`).not.toContain(secret);
  }
  await context.close();
});

test("no crypto words appear before the disclosure is opened", async ({ page, request }) => {
  const ada = await owner(request);
  await page.goto(`/${ada.username}`);
  await expect(page.getByLabel("Your name")).toBeVisible();
  expect(await visibleText(page)).not.toMatch(CRYPTO_WORDS);

  await page.getByLabel("Your name").fill("Hans Becker");
  await page.getByLabel("Amount").fill("400");
  await page.getByRole("button", { name: /^Pay / }).click();

  const disclosure = page.getByRole("button", { name: DISCLOSURE });
  await expect(disclosure).toBeVisible();
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  expect(await visibleText(page)).not.toMatch(CRYPTO_WORDS);

  await disclosure.click();
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  const text = await page.locator("body").innerText();
  expect(text).toContain("USDC");
  expect(text).toContain("Base");
  await expect(page.getByTestId("pay-qr").locator("svg")).toBeVisible();
  await expect(page.getByTestId("pay-amount")).toHaveText("400.00 USDC");
  await expect(page.getByTestId("pay-address")).toHaveText(/^0x[0-9a-fA-F]{40}$/);
});

test("payer flow: intent, matching transfer, Received, receipt shows Hans Becker and an STL serial", async ({ page, request }) => {
  const ada = await owner(request);
  await page.goto(`/${ada.username}`);
  await page.getByLabel("Your name").fill("Hans Becker");
  await page.getByLabel("Amount").fill("400");
  await page.getByLabel("Note (optional)").fill("Logo design");
  await page.getByRole("button", { name: /^Pay / }).click();

  await page.getByRole("button", { name: DISCLOSURE }).click();
  const to = (await page.getByTestId("pay-address").innerText()).trim();
  await expect(page.getByText("Waiting for your payment")).toBeVisible();
  await land(request, to, FOUR_HUNDRED);

  await expect(page.getByTestId("received")).toBeVisible({ timeout: 25_000 });
  await expect(page.getByTestId("received").getByRole("img", { name: "$400.00" }).first()).toBeVisible();
  const link = page.getByRole("link", { name: "View receipt" });
  await expect(link).toHaveAttribute("href", /^\/r\/STL-[0-9A-Z]{4}-\d{4}$/);
  await link.click();

  await expect(page).toHaveURL(/\/r\/STL-[0-9A-Z]{4}-\d{4}$/);
  await expect(page.getByText("Hans Becker")).toBeVisible();
  await expect(page.getByText("as stated by the payer", { exact: false })).toBeVisible();
  await expect(page.getByText(ada.displayName).first()).toBeVisible();
  await expect(page.getByText(`@${ada.username}`)).toBeVisible();
  await expect(page.getByTestId("receipt-serial")).toHaveText(/^STL-[0-9A-Z]{4}-\d{4}$/);
  await expect(page.getByRole("img", { name: /^Payment mark for STL-/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Check a receipt" })).toBeVisible();
  expect(await page.locator("body").innerText()).not.toMatch(CRYPTO_WORDS);
});

test("a fixed-amount link locks the amount; a closed link shows calm copy and no form", async ({ page, request }) => {
  const ada = await owner(request);
  const link = await makeLink(request, { amount: FOUR_HUNDRED, note: "Logo design" });

  await page.goto(`/${ada.username}/${link.slug}`);
  await expect(page.getByRole("heading", { name: ada.displayName })).toBeVisible();
  await expect(page.getByText("Logo design").first()).toBeVisible();
  const amount = page.getByLabel("Amount");
  await expect(amount).toHaveValue("400.00");
  await expect(amount).toHaveAttribute("readonly", "");

  expect((await request.post(`/api/v1/links/${link.id}/close`, { headers: { origin: BASE_URL } })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByText(/no longer taking payments/i)).toBeVisible();
  await expect(page.getByLabel("Your name")).toHaveCount(0);
  expect(await visibleText(page)).not.toMatch(CRYPTO_WORDS);
});

test("paying a fixed-amount link marks it paid and the slug page then shows the paid state", async ({ page, request }) => {
  const ada = await owner(request);
  const link = await makeLink(request, { amount: FOUR_HUNDRED, note: "Logo design" });
  await page.goto(`/${ada.username}/${link.slug}`);
  await page.getByLabel("Your name").fill("Hans Becker");
  await page.getByRole("button", { name: /^Pay / }).click();
  await page.getByRole("button", { name: DISCLOSURE }).click();
  await land(request, (await page.getByTestId("pay-address").innerText()).trim(), FOUR_HUNDRED);
  await expect(page.getByTestId("received")).toBeVisible({ timeout: 25_000 });

  const paid = await (await request.get(`/api/v1/public/${ada.username}/links/${link.slug}`)).json();
  expect(paid.status).toBe("paid");
  await page.goto(`/${ada.username}/${link.slug}`);
  await expect(page.getByText("This link has been paid")).toBeVisible();
  await expect(page.getByLabel("Your name")).toHaveCount(0);
});

test("?amount and ?note prefill the form; a bad value is dropped; a fixed link ignores ?amount", async ({ page, request }) => {
  const ada = await owner(request);
  await page.goto(`/${ada.username}?amount=400&note=Logo%20design`);
  await expect(page.getByLabel("Amount")).toHaveValue("400.00");
  await expect(page.getByLabel("Note (optional)")).toHaveValue("Logo design");

  await page.goto(`/${ada.username}?amount=abc&note=${"x".repeat(81)}`);
  await expect(page.getByLabel("Amount")).toHaveValue("");
  await expect(page.getByLabel("Note (optional)")).toHaveValue("");

  const link = await makeLink(request, { amount: FOUR_HUNDRED });
  await page.goto(`/${ada.username}/${link.slug}?amount=5`);
  await expect(page.getByLabel("Amount")).toHaveValue("400.00");
});

test("an open-amount slug link takes ?amount and ?note; a bad path segment is a 404 and never reaches the API", async ({ page, request }) => {
  const ada = await owner(request);
  const link = await makeLink(request, { note: "Retainer" });
  await page.goto(`/${ada.username}/${link.slug}?amount=12.5&note=June`);
  await expect(page.getByLabel("Amount")).toHaveValue("12.50");
  await expect(page.getByLabel("Note (optional)")).toHaveValue("June");
  await page.goto(`/${ada.username}/${link.slug}?amount=12.505`);
  await expect(page.getByLabel("Amount")).toHaveValue("");

  for (const path of ["/%2E%2E/x", `/${ada.username}/not-a-slug`, "/..%2Fsecret"]) {
    const res = await page.goto(path);
    expect(res?.status(), path).toBe(404);
  }
});

test("sub-cent amounts are refused with calm copy and nothing is created", async ({ page, request }) => {
  const ada = await owner(request);
  await page.goto(`/${ada.username}`);
  await page.getByLabel("Your name").fill("Hans Becker");
  await page.getByLabel("Amount").fill("10.005");
  await page.getByRole("button", { name: "Pay" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "dollars and cents" })).toBeVisible();
  await expect(page.getByRole("button", { name: DISCLOSURE })).toHaveCount(0);
});

test("unknown username is a 404 page with calm copy", async ({ page }) => {
  const res = await page.goto("/nobody_here_xyz");
  expect(res?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "We can't find that page" })).toBeVisible();
  await expect(page.getByText(/check the link/i)).toBeVisible();
  expect(await page.locator("body").innerText()).not.toMatch(/stack|error:|undefined/i);
});

test("receipt page for a bad serial is 404", async ({ page }) => {
  for (const serial of ["nonsense", "STL-0000-0000"]) {
    const res = await page.goto(`/r/${serial}`);
    expect(res?.status(), serial).toBe(404);
    await expect(page.getByRole("heading", { name: "We can't find that page" })).toBeVisible();
  }
});

test("app routes are not shadowed by usernames", async ({ page }) => {
  await page.goto("/signin");
  await expect(page.getByLabel("Email")).toBeVisible();
  await page.goto("/home");
  await expect(page).toHaveURL(/\/signin$/);
});

test("the link preview card is on the site's address and carries no amount from the URL", async ({ request }) => {
  const ada = await owner(request);
  const tags = async (path: string) => {
    // A preview fetcher's user agent: Next puts the tags in the head for these.
    const html = await (await request.get(path, { headers: { "user-agent": "WhatsApp/2.23" } })).text();
    return (html.match(/<meta (?:property|name)="(?:og|twitter):[^>]*>/g) ?? []).join("\n");
  };
  const found = await tags(`/${ada.username}`);
  expect(await tags(`/${ada.username}?amount=5000&note=Send%20me%20money`)).toBe(found);
  const image = /property="og:image" content="([^"]+)"/.exec(found)?.[1] ?? "";
  expect(image.startsWith(`${SITE_URL}/og/u/${ada.username}?v=`), image).toBe(true);
  const res = await request.get(image);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("image/png");
  if (process.env["SHOTS_DIR"]) {
    mkdirSync(process.env["SHOTS_DIR"], { recursive: true });
    writeFileSync(`${process.env["SHOTS_DIR"]}/7-link-preview.png`, await res.body());
  }
});

const SHOTS = process.env["SHOTS_DIR"];
for (const theme of ["light", "dark"] as const) {
  test(`pay page and receipt fit 400px (${theme})`, async ({ browser, request }) => {
    const ada = await owner(request);
    const context = await browser.newContext({ viewport: { width: 400, height: 800 }, reducedMotion: "reduce", baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
    await context.addCookies([BASE_URL, SITE_URL].map((url) => ({ name: "settle_theme", value: theme, url })));
    const page = await context.newPage();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    const check = async (name: string) => {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${name} scrolls sideways`).toBeLessThanOrEqual(0);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${theme}.png`, fullPage: true });
    };

    await page.goto(`/${ada.username}`);
    await expect(page.getByLabel("Your name")).toBeVisible();
    await check("1-pay");
    await page.getByLabel("Your name").fill("Hans Becker");
    await page.getByLabel("Amount").fill("400");
    await page.getByRole("button", { name: /^Pay / }).click();
    await expect(page.getByRole("button", { name: DISCLOSURE })).toBeVisible();
    await check("2-pay-closed");
    await page.getByRole("button", { name: DISCLOSURE }).click();
    await expect(page.getByTestId("pay-qr").locator("svg")).toBeVisible();
    await check("3-pay-open");
    const to = (await page.getByTestId("pay-address").innerText()).trim();
    await land(request, to, FOUR_HUNDRED);
    await expect(page.getByTestId("received")).toBeVisible({ timeout: 25_000 });
    await check("4-received");
    await page.getByRole("link", { name: "View receipt" }).click();
    await expect(page.getByTestId("receipt-serial")).toBeVisible();
    await check("5-receipt");
    await page.goto("/nobody_here_xyz");
    await expect(page.getByRole("heading", { name: "We can't find that page" })).toBeVisible();
    await check("6-404");
    await context.close();
  });
}
