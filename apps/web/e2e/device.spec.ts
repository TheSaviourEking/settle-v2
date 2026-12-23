import type { Browser, Page } from "@playwright/test";
import postgres from "postgres";
import { BASE_URL, createUser, E2E_DB_URL, expect, ipHeaders, lastCode, newContact, newUsername, test } from "./helpers";

// The new sign-in notice's page (/not-me/device): the link from the email, its ask, done, used and invalid views, and
// that only a press changes anything.

/** Set SHOTS_DIR to save the three views at phone and laptop widths. */
const SHOTS = process.env["SHOTS_DIR"];

async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const was = page.viewportSize();
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: width > 1000 ? 900 : width < 360 ? 640 : 844 });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    // Polled: the theme switch is still sliding into place for a moment after a resize.
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${name} scrolls sideways at ${width}`).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `${SHOTS}/${name}-${width}.png` });
  }
  if (was) await page.setViewportSize(was);
}

/** Another browser: its own cookies and address. */
async function another(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  return ctx.newPage();
}

/** The link in the newest sign-in email to `contact` (the fake notifier's record). */
async function emailedLink(contact: string): Promise<string> {
  const sql = postgres(E2E_DB_URL, { max: 1, onnotice: () => {} });
  try {
    let token = "";
    await expect
      .poll(
        async () => {
          const [row] = await sql<{ token: string | null }[]>`
            select value -> 'data' ->> 'token' as token from fake.kv
            where ns = 'notifier' and value ->> 'to' = ${contact} and value ->> 'template' = 'new_sign_in'
            order by seq desc limit 1`;
          token = row?.token ?? "";
          return token.length;
        },
        { timeout: 20_000 },
      )
      .toBeGreaterThan(0);
    return `/not-me/device?t=${encodeURIComponent(token)}`;
  } finally {
    await sql.end();
  }
}

const signedIn = async (page: Page): Promise<number> => (await page.request.get("/api/v1/me")).status();

test("a sign-in from another browser is emailed; its link signs out that browser only, on a press", async ({ page, browser }) => {
  const contact = newContact();
  const used = await createUser(page.request, contact, newUsername());

  const other = await another(browser);
  await other.goto("/signin");
  await other.getByLabel("Email").fill(contact);
  await other.getByRole("button", { name: "Send me a code" }).click();
  await other.getByLabel("6-digit code").fill(await lastCode(other.request, contact, used));
  await other.getByRole("button", { name: "Continue" }).click();
  await expect(other).toHaveURL(/\/home$/);
  const cookie = (await other.context().cookies()).find((c) => c.name === "settle_device");
  expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax" });
  const link = await emailedLink(contact);

  const reader = await another(browser);
  const presses: string[] = [];
  reader.on("request", (r) => {
    if (r.url().includes("/api/v1/not-me")) presses.push(r.method());
  });
  await reader.goto(link);
  await expect(reader.getByRole("heading", { name: "Wasn't you? Sign that device out." })).toBeVisible();
  await expect(reader.getByText("This signs out the device in our message. Your other devices stay signed in.")).toBeVisible();
  await expect(reader).toHaveURL(/\/not-me\/device$/);
  await expect(reader.getByRole("link", { name: "It was me" })).toBeVisible();
  await shots(reader, "page-ask");
  // Loading it asked nothing and changed nothing.
  expect(presses).toEqual([]);
  expect([await signedIn(page), await signedIn(other)]).toEqual([200, 200]);

  await reader.getByRole("button", { name: "Sign it out" }).click();
  await expect(reader.getByRole("heading", { name: "That device is signed out." })).toBeVisible();
  await expect(reader.getByText("To sign in, it had to have a code we sent you. Someone may be able to read your email or texts. If you use email with Settle, change that email's password now.")).toBeVisible();
  await expect(reader.getByRole("link", { name: "Close" })).toBeVisible();
  await shots(reader, "page-done");
  expect(presses).toEqual(["POST"]);
  expect([await signedIn(page), await signedIn(other)]).toEqual([200, 401]);

  // The same link again.
  await reader.goto(link);
  await reader.getByRole("button", { name: "Sign it out" }).click();
  await expect(reader.getByRole("heading", { name: "That device is already signed out." })).toBeVisible();
  await shots(reader, "page-used");
  expect(await signedIn(page)).toBe(200);
  await other.context().close();
  await reader.context().close();
});

test("a link that isn't one of ours says it has expired", async ({ page }) => {
  await page.goto(`/not-me/device?t=${"x".repeat(43)}`);
  await page.getByRole("button", { name: "Sign it out" }).click();
  await expect(page.getByRole("heading", { name: "This link has expired." })).toBeVisible();
  await expect(page.getByRole("link", { name: "contact us" })).toHaveAttribute("href", "mailto:support@settleme.cash");
  await shots(page, "page-invalid");
  // Without any token there is nothing to press.
  await page.goto("/not-me/device");
  await expect(page.getByRole("heading", { name: "This link has expired." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign it out" })).toHaveCount(0);
});

test("a press that gets no answer keeps the button", async ({ page }) => {
  await page.route("**/api/v1/not-me/device", (route) => route.abort());
  await page.goto(`/not-me/device?t=${"x".repeat(43)}`);
  await page.getByRole("button", { name: "Sign it out" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "We couldn't reach Settle" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign it out" })).toBeEnabled();
});
