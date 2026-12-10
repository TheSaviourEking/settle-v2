import type { Page } from "@playwright/test";
import { BANK, BASE_URL, createUser, expect, lastCode, newContact, newUsername, pay, test } from "./helpers";

const HUNDRED = "100000000"; // $100.00 in micro-units
const BANK_LABEL = `${BANK.name} ···${BANK.account.slice(-4)}`;

/** The page's own alert: Next's route announcer is an empty role=alert too. */
const alertOf = (page: Page) => page.getByRole("alert").filter({ hasText: /\S/ });

/** A signed-in user holding $100.00. Returns the contact and the sign-in code already used, so the step-up code can be told from it. */
async function funded(page: Page): Promise<{ contact: string; used: string }> {
  const contact = newContact();
  const username = newUsername();
  const used = await createUser(page.request, contact, username);
  await pay(page, username, "Hans Becker", HUNDRED);
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible({ timeout: 20_000 });
  return { contact, used };
}

/** The seeded account number is nowhere on the page, only bank name and last 4. */
const noAccountNumber = async (page: Page): Promise<void> => expect(await page.content()).not.toContain(BANK.account);

/** Amount, Review, then Confirm cash out up to the code screen. */
async function toReview(page: Page, amount: string): Promise<void> {
  await page.goto("/cash-out");
  await expect(page.getByTestId("limit-line")).toBeVisible();
  await noAccountNumber(page); // the amount step
  await page.getByLabel("Amount").fill(amount);
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.getByText("This rate is held for you")).toBeVisible();
  await noAccountNumber(page); // the review
}

/** Confirm cash out, read the step-up code the fake notifier sent, and submit it. */
async function confirmWithCode(page: Page, contact: string, used: string): Promise<void> {
  await page.getByRole("button", { name: "Confirm cash out" }).click();
  await expect(page.getByRole("heading", { name: "Confirm it's you" })).toBeVisible();
  await noAccountNumber(page); // the code step
  const code = await lastCode(page.request, contact, used);
  await page.getByLabel("6-digit code").fill(code);
  await page.getByRole("button", { name: "Confirm cash out" }).click();
}

test("cash out $50 arrives", async ({ page }) => {
  test.setTimeout(90_000);
  const { contact, used } = await funded(page);
  await toReview(page, "50");
  await expect(page.getByTestId("ngn-net")).toHaveText("₦70,270.30");
  await expect(page.getByText("$1 = ₦1,416.74")).toBeVisible();
  await expect(page.getByText("Fee, 0.8%")).toBeVisible();
  await expect(page.getByText("−₦566.70")).toBeVisible();
  await expect(page.getByText("Usually under a minute")).toBeVisible();
  await confirmWithCode(page, contact, used);
  await expect(page.getByText(`On its way to ${BANK_LABEL}`).or(page.getByText(`Arrived in ${BANK_LABEL}`))).toBeVisible();
  await expect(page.getByText(new RegExp(`Arrived in ${BANK_LABEL}, in \\d+ seconds?`))).toBeVisible({ timeout: 60_000 });
  await noAccountNumber(page); // the status page
  // The row on Home is a deduction, and the account number is nowhere on the page.
  await page.goto("/home");
  const row = page.getByRole("listitem").filter({ hasText: `Cash out to ${BANK_LABEL}` });
  await expect(row).toContainText("−");
  await expect(row).toContainText("Arrived");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$50.00" })).toBeVisible();
  await noAccountNumber(page);
});

test("a failed cash-out comes back", async ({ page }) => {
  test.setTimeout(120_000);
  const { contact, used } = await funded(page);
  await toReview(page, "10.66");
  await confirmWithCode(page, contact, used);
  await expect(page.getByText(`Your cash out to ${BANK_LABEL} didn't go through. $10.66 is back in your balance.`)).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("link", { name: "Try again" })).toBeVisible();
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible({ timeout: 20_000 });
  // Not shown as a deduction.
  const row = page.getByRole("listitem").filter({ hasText: `Cash out to ${BANK_LABEL}` });
  await expect(row).toContainText("Didn't go through");
  await expect(row).toContainText("Back in your balance");
  await expect(row).not.toContainText("−");
});

test("over the limit keeps the API's words, which say getting paid is never paused", async ({ page }) => {
  await funded(page);
  await page.goto("/cash-out");
  await expect(page.getByTestId("limit-line")).toHaveText("Left to cash out or send today: $0.00 used of $200.00");
  await page.getByLabel("Amount").fill("250");
  await page.getByRole("button", { name: "Review" }).click();
  await expect(alertOf(page)).toHaveText("The most you can cash out at once today is $200.00. Your balance is unchanged. Getting paid is never paused by a limit.");
  await page.getByLabel("Amount").fill("0.5");
  await page.getByRole("button", { name: "Review" }).click();
  await expect(alertOf(page)).toHaveText("The smallest cash out is $1.00.");
});

test("over what is left today keeps the API's LIMIT_EXCEEDED words, with the verify line", async ({ page }) => {
  test.setTimeout(90_000);
  const contact = newContact();
  const username = newUsername();
  const used = await createUser(page.request, contact, username);
  await pay(page, username, "Hans Becker", "300000000");
  await page.goto("/home");
  await expect(page.getByTestId("balance").getByRole("img", { name: "$300.00" })).toBeVisible({ timeout: 20_000 });
  // $150 out through the API: a quote, a step-up code, the confirm.
  const options = (await (await page.request.get("/api/v1/cashout/options")).json()) as { bankAccounts: { id: string }[] };
  const headers = { origin: BASE_URL };
  const q = await page.request.post("/api/v1/cashout/quotes", { data: { amountUsd: "150000000", bankAccountId: options.bankAccounts[0]?.id }, headers });
  expect(q.ok()).toBe(true);
  const { id: quoteId } = (await q.json()) as { id: string };
  expect((await page.request.post("/api/v1/step-up/code", { data: { purpose: "cash_out", subjectId: quoteId }, headers })).ok()).toBe(true);
  const code = await lastCode(page.request, contact, used);
  expect((await page.request.post("/api/v1/cashouts", { data: { quoteId, code }, headers })).ok()).toBe(true);

  // $100 is under the $200 a time, and within the balance, but over the $50 left today: the API's own refusal.
  await page.goto("/cash-out");
  await expect(page.getByTestId("limit-line")).toHaveText("Left to cash out or send today: $150.00 used of $200.00");
  await page.getByLabel("Amount").fill("100");
  await page.getByRole("button", { name: "Review" }).click();
  await expect(alertOf(page)).toHaveText(
    "That is over today's limit for money out. You can cash out $50.00 more today. Your balance is unchanged. Getting paid is never paused by a limit.",
  );
  const prompt = page.getByTestId("verify-prompt");
  await expect(prompt).toHaveText("Verify your NIN and BVN to raise it to $2,000 a day. Verify");
  await expect(prompt.getByRole("link", { name: "Verify" })).toHaveAttribute("href", "/settings/verify?return=/cash-out");
});
