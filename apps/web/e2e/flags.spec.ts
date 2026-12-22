import type { APIRequestContext, Page } from "@playwright/test";
import { BASE_URL, createUser, expect, lastCode, newContact, newUsername, pay, test } from "./helpers";

// Every test here flips a feature flag that all tests share. The "flags" project runs this file after every other
// test, on one worker, so nothing else runs while a flag is flipped; each test still switches its flag back in
// `finally`, and starts by setting the flags it needs.

const HUNDRED = "100000000";
const ORIGIN = { origin: BASE_URL };

/** The page's own alert: Next's route announcer is an empty role=alert too. */
const alertOf = (page: Page) => page.getByRole("alert").filter({ hasText: /\S/ });

async function setFlags(request: APIRequestContext, flags: Record<string, boolean>): Promise<void> {
  expect((await request.post("/api/v1/_test/config/flags", { data: flags })).ok()).toBe(true);
}

/** A signed-in user holding $100.00, on Home. */
async function funded(page: Page): Promise<{ contact: string; username: string; used: string }> {
  const contact = newContact();
  const username = newUsername();
  const used = await createUser(page.request, contact, username);
  await pay(page, username, "Hans Becker", HUNDRED);
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible({ timeout: 20_000 });
  return { contact, username, used };
}

test("paused shows the banner and blocks confirm", async ({ page }) => {
  test.setTimeout(60_000);
  const { contact, used } = await funded(page);
  try {
    // A quote taken before the pause: confirming it is refused.
    await page.goto("/cash-out");
    await page.getByLabel("Amount").fill("20");
    await page.getByRole("button", { name: "Review" }).click();
    await expect(page.getByText("This rate is held for you")).toBeVisible();
    await setFlags(page.request, { payoutsPaused: true });
    await page.getByRole("button", { name: "Confirm cash out" }).click();
    await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
    await page.getByLabel("6-digit code").fill(await lastCode(page.request, contact, used));
    await page.getByRole("button", { name: "Confirm cash out" }).click();
    await expect(alertOf(page)).toHaveText("Cash outs are paused right now. Your dollars are safe.");

    // Home says so, and a new cash out cannot be started.
    await page.goto("/home");
    await expect(page.getByTestId("paused-banner")).toContainText("Cash-outs are paused right now. Your dollars are safe.");
    await expect(page.getByTestId("paused-banner")).toContainText("Getting paid works as normal.");
    await expect(page.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible();
    await page.goto("/cash-out");
    await expect(page.getByTestId("paused-banner")).toBeVisible();
    await expect(page.getByRole("button", { name: "Review" })).toBeDisabled();
  } finally {
    await setFlags(page.request, { payoutsPaused: false });
  }
  await page.goto("/home");
  await expect(page.getByTestId("paused-banner")).toHaveCount(0);
});

test("a paused send shows the banner and disables Send", async ({ page }) => {
  await funded(page);
  try {
    await setFlags(page.request, { sendsPaused: true });
    await page.goto("/home");
    await expect(page.getByTestId("paused-banner")).toContainText("Sending is paused right now. Your dollars are safe.");
    await expect(page.getByTestId("paused-banner")).toContainText("Getting paid works as normal.");
    await expect(page.getByRole("main").getByRole("button", { name: "Send" })).toBeDisabled();
    // Only sending is paused: Cash out still opens.
    await expect(page.getByRole("main").getByRole("link", { name: "Cash out" })).toBeVisible();
  } finally {
    await setFlags(page.request, { sendsPaused: false });
  }
  await page.goto("/home");
  await expect(page.getByTestId("paused-banner")).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("link", { name: "Send" })).toBeVisible();
});

test("with withdrawals off, a Tier 1 user sees no crypto wallet option", async ({ page }) => {
  await funded(page);
  await setFlags(page.request, { withdrawalsEnabled: false });
  const probe = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/withdraw-addresses");
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Privacy/ })).toBeVisible();
  // The probe answered WITHDRAWALS_OFF: no disclosure, and no crypto word anywhere.
  const answer = await probe;
  expect([answer.status(), ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([403, "WITHDRAWALS_OFF"]);
  await expect(page.getByRole("button", { name: "Sending to a crypto wallet?" })).toHaveCount(0);
  expect(await page.locator("body").innerText()).not.toMatch(/USDC|wallet|crypto|0x/i);
});

// ---- Tier 3 ------------------------------------------------------------------------------------------------------

/** The fake bank's account holder (`BANK.holder`, ADA OKONKWO), as an ID would name her. */
const ADA = { first: "Ada", middle: null, last: "Okonkwo" };

function idNumber(): string {
  for (;;) {
    const n = `${Math.floor(1 + Math.random() * 9)}${Array.from({ length: 10 }, () => Math.floor(Math.random() * 10)).join("")}`;
    if (!n.endsWith("99")) return n;
  }
}

/** A real PNG (an 8×8 grey square): the page decodes and re-encodes it as a JPEG before it is sent. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAD0lEQVR4nGOowAEYhpYEACrVWgFd/AL1AAAAAElFTkSuQmCC", "base64");
const photo = (name: string) => ({ name, mimeType: "image/png", buffer: PNG });

test("a Tier 2 user sends an address, an ID photo and a selfie, and sees it sent for checking", async ({ page }) => {
  test.setTimeout(90_000);
  const contact = newContact();
  const username = newUsername();
  await createUser(page.request, contact, username);
  // Tier 2 with both IDs on file, through the real Tier 2 check.
  const n = { nin: idNumber(), bvn: idNumber() };
  for (const kind of ["nin", "bvn"] as const) {
    expect((await page.request.post("/api/v1/_test/kyc/identity", { data: { kind, number: n[kind], name: ADA } })).ok()).toBe(true);
  }
  const verified = await page.request.post("/api/v1/verify/id", { data: n, headers: ORIGIN });
  expect(await verified.json()).toEqual({ tier: 2 });

  try {
    await setFlags(page.request, { tier3Enabled: true });
    // The one way in routes a Tier 2 account with nothing missing to the Tier 3 step.
    await page.goto("/settings/verify");
    await expect(page).toHaveURL(/\/settings\/verify\/tier3$/);
    await expect(page.getByRole("heading", { name: "Raise your limit to $10,000 a day" })).toBeVisible();
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(alertOf(page)).toHaveText("Add your street address, city and state in Nigeria. Your balance and limits are unchanged.");
    await page.getByLabel("Street address").fill("12 Admiralty Way");
    await page.getByLabel("City").fill("Lekki");
    await page.getByLabel("State").fill("Lagos");
    await page.getByRole("button", { name: "Continue" }).click();

    await expect(page.getByRole("heading", { name: "A photo of your ID document" })).toBeVisible();
    const send = page.getByRole("button", { name: "Send for checking" });
    await expect(send).toBeDisabled();
    await page.locator("#cap-front").setInputFiles(photo("front.png"));
    await expect(page.getByRole("img", { name: "Front of your ID, taken" })).toBeVisible();
    await expect(page.locator('label[for="cap-front"]')).toHaveText("Retake front of your id");

    // Back, then on again: the photo the page holds is the photo the screen shows (I-2), and nothing else is sent.
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByLabel("Street address")).toHaveValue("12 Admiralty Way");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("img", { name: "Front of your ID, taken" })).toBeVisible();
    await expect(page.getByRole("img", { name: "A selfie, not taken yet" })).toBeVisible();
    await expect(send).toBeDisabled();

    await page.locator("#cap-selfie").setInputFiles(photo("selfie.png"));
    await expect(page.getByRole("img", { name: "A selfie, taken" })).toBeVisible();
    await expect(send).toBeEnabled();
    await send.click();
    await expect(page.getByTestId("verify-state")).toHaveText("Sent for checking.");
    await expect(page.getByText("If the check passes")).toBeVisible();

    // The API holds it as a check with the provider, and every way in says it is being checked.
    const view = (await (await page.request.get("/api/v1/verify")).json()) as { tier: number; pending: unknown };
    expect(view.tier).toBe(2);
    expect(view.pending).not.toBeNull();
    await page.reload();
    await expect(page.getByTestId("verify-state")).toHaveText("Sent for checking.");
    await page.goto("/settings/limits");
    await expect(page.getByTestId("tier-3")).toContainText("Checking. The result will show here.");
  } finally {
    await setFlags(page.request, { tier3Enabled: false });
  }
});
