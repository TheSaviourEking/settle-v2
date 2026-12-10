import type { Page } from "@playwright/test";
import { BASE_URL, createUser, expect, lastCode, newContact, newUsername, pay, test } from "./helpers";

const HUNDRED = "100000000";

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

test("limits page shows used and remaining", async ({ page }) => {
  test.setTimeout(60_000);
  const a = await funded(page);
  // Cash out $20 through the API: a quote, a step-up code, the confirm.
  const options = (await (await page.request.get("/api/v1/cashout/options")).json()) as { bankAccounts: { id: string }[] };
  const bankAccountId = options.bankAccounts[0]?.id;
  expect(bankAccountId).toBeTruthy();
  const headers = { origin: BASE_URL };
  const q = await page.request.post("/api/v1/cashout/quotes", { data: { amountUsd: "20000000", bankAccountId }, headers });
  expect(q.ok()).toBe(true);
  const { id: quoteId } = (await q.json()) as { id: string };
  expect((await page.request.post("/api/v1/step-up/code", { data: { purpose: "cash_out", subjectId: quoteId }, headers })).ok()).toBe(true);
  const code = await lastCode(page.request, a.contact, a.used);
  expect((await page.request.post("/api/v1/cashouts", { data: { quoteId, code }, headers })).ok()).toBe(true);

  await page.goto("/settings");
  await expect(page.getByRole("link", { name: /^Limits/ })).toContainText("Tier 1, $200 a day");
  await page.getByRole("link", { name: /^Limits/ }).click();
  await expect(page).toHaveURL(/\/settings\/limits$/);
  await expect(page.getByTestId("limits-left")).toHaveText("$180.00");
  await expect(page.getByTestId("limits-used")).toHaveText("$20.00 used of $200.00");
  await expect(page.getByText(/^Resets at /)).toBeVisible();
  await expect(page.getByText("Cash-outs and sends count together. Getting paid is never paused by a limit.")).toBeVisible();
  await expect(page.getByTestId("tier-1")).toContainText("You're here");
  await expect(page.getByTestId("tier-2").getByRole("link", { name: "Verify your NIN and BVN" })).toHaveAttribute("href", "/settings/verify");
  await expect(page.getByTestId("tier-3")).toContainText("Open to you after Tier 2");
});

test("a frozen user sees the banner and cannot open cash out", async ({ page }) => {
  // A fresh user, left frozen: there is no unfreeze route (only ops can clear a freeze).
  const a = await funded(page);
  await expect(page.getByRole("link", { name: "Cash out" })).toBeVisible();
  expect((await page.request.post("/api/v1/_test/users/frozen", { data: { username: a.username } })).ok()).toBe(true);

  await page.goto("/home");
  const banner = page.getByTestId("frozen-banner");
  await expect(banner).toContainText("Money can't leave your account while we check something.");
  await expect(banner).toContainText("Your balance is safe. We'll email you. Getting paid works as normal.");
  await expect(page.getByRole("button", { name: "Cash out" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
  await expect(page.getByRole("link", { name: "Cash out" })).toHaveCount(0);
  await expect(page.getByText("Cash out and Send are off while we check. Your link still works.")).toBeVisible();
  // The balance never changes.
  await expect(page.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible();

  // A deep link to Cash out says the same, and Review stays off.
  await page.goto("/cash-out");
  await expect(page.getByTestId("frozen-banner")).toBeVisible();
  await page.getByLabel("Amount").fill("20");
  await expect(page.getByRole("button", { name: "Review" })).toBeDisabled();
});

test("a paused send shows the banner and disables Send", async ({ page }) => {
  await funded(page);
  // The switch is shared by every test: on for as short a time as possible, and always off again.
  const setPaused = async (sendsPaused: boolean) => expect((await page.request.post("/api/v1/_test/config/flags", { data: { sendsPaused } })).ok()).toBe(true);
  await setPaused(true);
  try {
    await page.goto("/home");
    await expect(page.getByTestId("paused-banner")).toContainText("Sending is paused right now. Your dollars are safe.");
    await expect(page.getByTestId("paused-banner")).toContainText("Getting paid works as normal.");
    await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
    // Only sending is paused: Cash out still opens.
    await expect(page.getByRole("link", { name: "Cash out" })).toBeVisible();
  } finally {
    await setPaused(false);
  }
  await page.goto("/home");
  await expect(page.getByTestId("paused-banner")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Send" })).toBeVisible();
});
