import type { Page } from "@playwright/test";
import { createUser, expect, ipHeaders, lastCode, newContact, newUsername, pay, test, BANK, BASE_URL, SITE_URL } from "./helpers";

// The public site: the landing page, pricing, security and the receipt check. Set SHOTS_DIR to save each page at laptop
// and phone size in both themes.
const SHOTS = process.env["SHOTS_DIR"];
const SIZES = { laptop: { width: 1280, height: 800 }, tablet: { width: 768, height: 1024 }, phone: { width: 360, height: 740 } } as const;
const PAGES = [
  { path: "/", name: "landing", heading: /^Get paid by anyone, anywhere\./ },
  { path: "/pricing", name: "pricing", heading: /^See the naira/ },
  { path: "/security", name: "security", heading: /./ },
  { path: "/check", name: "check", heading: "Is this payment real?" },
] as const;

const sideways = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/** The whole page. The paper grain is fixed to the window, so in a full-page picture it would cover only the top. */
const shot = async (page: Page, name: string): Promise<void> => {
  await page.waitForLoadState("networkidle"); // `style` changes <html>, which React must have finished reading
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true, style: ".stl-grain::after{display:none}" });
};

for (const theme of ["light", "dark"] as const) {
  test(`every page fits a laptop, a tablet and a phone (${theme})`, async ({ browser }) => {
    const context = await browser.newContext({ reducedMotion: "reduce", baseURL: SITE_URL, extraHTTPHeaders: ipHeaders() });
    await context.addCookies([{ name: "settle_theme", value: theme, url: SITE_URL }]);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    for (const p of PAGES) {
      for (const [size, viewport] of Object.entries(SIZES)) {
        await page.setViewportSize(viewport);
        await page.goto(p.path);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(p.heading);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        expect(await sideways(page), `${p.name} scrolls sideways on a ${size}`).toBeLessThanOrEqual(0);
        const below = await page.evaluate(() => document.documentElement.scrollHeight - window.scrollY - (document.querySelector("footer")?.getBoundingClientRect().bottom ?? 0));
        expect(below, `${p.name} has empty space under the footer on a ${size}`).toBeLessThanOrEqual(1);
        if (SHOTS && size !== "tablet") await shot(page, `${p.name}-${size}-${theme}`);
      }
    }
    expect(errors).toEqual([]);
    await context.close();
  });
}

test("a free name picked on the landing page is waiting at the username step", async ({ page, request }) => {
  const contact = newContact();
  const username = newUsername();
  await page.goto(SITE_URL);
  await page.getByLabel("Username").fill(username);
  await expect(page.getByText(`${new URL(SITE_URL).host}/${username} is free.`)).toBeVisible();
  await page.locator("#start").getByRole("button", { name: "Get your link" }).click();
  await expect(page).toHaveURL(`${BASE_URL}/signup`); // on the app, with the name taken off the address

  await page.getByLabel("Email").fill(contact);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByLabel("6-digit code").fill(await lastCode(request, contact));
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Bank").selectOption({ label: BANK.name });
  await page.getByLabel("Account number").fill(BANK.account);
  await page.getByRole("button", { name: "Check account" }).click();
  await page.getByRole("button", { name: "Yes, that's me" }).click();
  await expect(page.getByLabel("Username")).toHaveValue(username);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Ada Okonkwo" })).toBeVisible();
});

test("a taken, reserved or too-short name can't be claimed", async ({ page, playwright }) => {
  const taken = newUsername();
  const other = await playwright.request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  await createUser(other, newContact(), taken);
  await other.dispose();
  await page.goto(SITE_URL);
  const claim = page.locator("#start").getByRole("button", { name: "Get your link" });
  await page.getByLabel("Username").fill(taken);
  await expect(page.getByText(`${new URL(SITE_URL).host}/${taken} is taken. Try another name.`)).toBeVisible();
  await expect(claim).toBeDisabled();
  // The site's own addresses can never be someone's payment link.
  for (const own of ["pricing", "security", "check"]) {
    await page.getByLabel("Username").fill(own);
    await expect(page.getByText(`${new URL(SITE_URL).host}/${own} is taken. Try another name.`)).toBeVisible();
  }
  await page.getByLabel("Username").fill("ab");
  await expect(claim).toBeDisabled();
});

test("the calculator takes the fee off, and says when an amount is too small or too big", async ({ page }) => {
  await page.goto(`${SITE_URL}/pricing`);
  const left = page.getByTestId("calc-left").getByRole("img");
  await expect(left).toHaveAccessibleName("$396.80"); // 0.8% of $400 is $3.20
  await expect(page.getByText("$3.20")).toBeVisible();
  await page.getByRole("button", { name: "$100", exact: true }).click();
  await expect(left).toHaveAccessibleName("$99.20");
  await page.getByLabel("You cash out").fill("0.50");
  await expect(page.getByText("The smallest cash-out is $1.")).toBeVisible();
  await page.getByLabel("You cash out").fill("999999");
  await expect(page.getByText(/above the highest daily limit/)).toBeVisible();
});

test("a receipt number is checked: real however it's typed, missing, and not a number at all", async ({ page, browser }) => {
  const username = newUsername();
  await createUser(page.request, newContact(), username);
  await pay(page, username, "Hans Becker", "400000000");
  let serial = "";
  await expect(async () => {
    serial = /STL-[0-9A-Z]{4}-\d{4}/.exec(await (await page.request.get("/api/v1/activity")).text())?.[0] ?? "";
    expect(serial).not.toBe("");
  }).toPass({ timeout: 20_000 });

  // Someone with no account checks it.
  const context = await browser.newContext({ baseURL: SITE_URL, extraHTTPHeaders: ipHeaders() });
  const visitor = await context.newPage();
  const check = async (typed: string) => {
    await visitor.getByLabel("Receipt number").fill(typed);
    await visitor.getByRole("button", { name: "Check", exact: true }).click();
  };
  await visitor.goto("/check");
  await check(serial.toLowerCase().replaceAll("-", " "));
  await expect(visitor.getByText("This receipt is real.")).toBeVisible();
  const receipt = visitor.getByRole("article", { name: `Receipt ${serial}` });
  await expect(receipt.getByRole("img", { name: "$400.00" })).toBeVisible();
  await expect(receipt.getByText("Hans Becker")).toBeVisible();
  await expect(receipt.getByText(`@${username}`)).toBeVisible();
  expect(await visitor.locator("body").innerText()).not.toContain(BANK.account);
  if (SHOTS) {
    for (const size of ["laptop", "phone"] as const) {
      await visitor.setViewportSize(SIZES[size]);
      await visitor.reload();
      await shot(visitor, `check-real-${size}-light`);
    }
  }

  await check("STL-0000-0000");
  await expect(visitor.getByText("No receipt has this number.")).toBeVisible();
  await check("hello");
  await expect(visitor.getByText(/Receipt numbers look like/)).toBeVisible();
  await expect(visitor.getByText("This receipt is real.")).toHaveCount(0);
  await context.close();
});

test("the phone menu opens, closes with Escape and leads to a page; questions open", async ({ page }) => {
  await page.setViewportSize(SIZES.phone);
  await page.goto(SITE_URL);
  const menu = page.getByRole("navigation", { name: "Menu" });
  await expect(menu).toBeHidden();
  await page.getByRole("button", { name: "Menu" }).click();
  await expect(menu.getByRole("link", { name: "Sign in" })).toBeInViewport({ ratio: 1 });
  // It fills the window under the header, and the page behind it is out of reach.
  const at = await page.locator("#site-menu").boundingBox();
  expect(Math.round((at?.y ?? 0) + (at?.height ?? 0))).toBe(SIZES.phone.height);
  await expect(page.locator("main")).toHaveAttribute("inert");
  if (SHOTS) {
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOTS}/menu-phone-light.png` });
    await menu.getByRole("button", { name: "Dark" }).click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOTS}/menu-phone-dark.png` });
  }
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page.getByRole("button", { name: "Menu" })).toBeFocused();
  await expect(page.locator("main")).not.toHaveAttribute("inert");
  await page.getByText("What if a cash-out fails?").click();
  await expect(page.getByText(/Your dollars come back/)).toBeVisible();
  await page.getByRole("button", { name: "Menu" }).click();
  await menu.getByRole("link", { name: "Pricing" }).click();
  await expect(page).toHaveURL(/\/pricing$/);
  await expect(menu).toBeHidden();
});

test("Sign in opens Home for someone signed in, and the sign-in page for anyone else", async ({ page, browser }) => {
  await createUser(page.request, newContact(), newUsername());
  await page.goto(SITE_URL);
  await page.getByRole("banner").getByRole("link", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${BASE_URL}/home`);
  // The site itself never gets the session.
  expect((await page.context().cookies(SITE_URL)).map((c) => c.name)).not.toContain("settle_session");
  expect((await page.context().cookies(BASE_URL)).map((c) => c.name)).toContain("settle_session");

  const context = await browser.newContext({ extraHTTPHeaders: ipHeaders() });
  const visitor = await context.newPage();
  await visitor.goto(SITE_URL);
  await visitor.getByRole("banner").getByRole("link", { name: "Sign in" }).click();
  await expect(visitor).toHaveURL(`${BASE_URL}/signin`);
  await visitor.getByRole("link", { name: "Back" }).click();
  await expect(visitor.getByRole("heading", { level: 1 })).toHaveText(/^Get paid by anyone, anywhere\./);
  expect(new URL(visitor.url()).origin).toBe(SITE_URL);
  await context.close();
});

test("a page asked for on the wrong address opens on the right one", async ({ page }) => {
  test.skip(SITE_URL === BASE_URL, "one address serves both here");
  for (const [asked, lands] of [
    [`${SITE_URL}/signin`, `${BASE_URL}/signin`],
    [`${SITE_URL}/not-me?t=abc`, `${BASE_URL}/not-me`], // the page takes the token off the address itself
    [`${BASE_URL}/pricing`, `${SITE_URL}/pricing`],
    [`${BASE_URL}/nobody_here_xyz?amount=5`, `${SITE_URL}/nobody_here_xyz?amount=5`],
    [`${BASE_URL}/`, `${BASE_URL}/signin`],
  ] as const) {
    await page.goto(asked);
    await expect(page, asked).toHaveURL(lands);
  }
});
