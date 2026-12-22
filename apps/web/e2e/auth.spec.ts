import { BANK, expect, ipHeaders, test, createUser, lastCode, newContact, newUsername, BASE_URL, SITE_URL } from "./helpers";

test("new user signs up with bank and username and lands on home", async ({ page, request }) => {
  const contact = newContact();
  const username = newUsername();

  await page.goto(SITE_URL);
  await page.getByRole("main").getByRole("link", { name: "Get your link" }).first().click();
  await expect(page).toHaveURL(/\/signup$/);

  await page.getByLabel("Email").fill(contact);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByLabel("6-digit code").fill(await lastCode(request, contact));
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page).toHaveURL(/\/signup\/bank$/);
  await page.getByLabel("Bank").selectOption({ label: BANK.name });
  await page.getByLabel("Account number").fill(BANK.account);
  await page.getByRole("button", { name: "Check account" }).click();
  await expect(page.getByText(BANK.holder)).toBeVisible();
  await page.getByRole("button", { name: "Yes, that's me" }).click();

  await expect(page).toHaveURL(/\/signup\/username$/);
  const before = await page.locator(".stl-coin path").first().getAttribute("d");
  await page.getByLabel("Username").fill(username);
  await expect(page.getByText(`${new URL(SITE_URL).host}/${username} is free`)).toBeVisible();
  // The Mark is drawn from what is typed.
  await expect.poll(() => page.locator(".stl-coin path").first().getAttribute("d")).not.toBe(before);
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByRole("heading", { name: "Ada Okonkwo" })).toBeVisible();
});

test("existing user signs in with a code", async ({ page, request, playwright }) => {
  const contact = newContact();
  const api = await playwright.request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  const used = await createUser(api, contact, newUsername());
  await api.dispose();

  await page.goto("/signin");
  await page.getByLabel("Email").fill(contact);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByLabel("6-digit code").fill(await lastCode(request, contact, used));
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByRole("heading", { name: "Ada Okonkwo" })).toBeVisible();
});

test('taken username shows "That username is taken"', async ({ page, request, playwright }) => {
  const taken = newUsername();
  const api = await playwright.request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: ipHeaders() });
  await createUser(api, newContact(), taken);
  await api.dispose();

  const contact = newContact();
  await page.goto("/signup");
  await page.getByLabel("Email").fill(contact);
  await page.getByRole("button", { name: "Send me a code" }).click();
  await page.getByLabel("6-digit code").fill(await lastCode(request, contact));
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Bank").selectOption({ label: BANK.name });
  await page.getByLabel("Account number").fill(BANK.account);
  await page.getByRole("button", { name: "Check account" }).click();
  await page.getByRole("button", { name: "Yes, that's me" }).click();

  await page.getByLabel("Username").fill(taken);
  await expect(page.getByText("That username is taken")).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
});

test("wrong code shows the error and keeps the form", async ({ page, request }) => {
  const contact = newContact();
  await page.goto("/signin");
  await page.getByLabel("Email").fill(contact);
  await page.getByRole("button", { name: "Send me a code" }).click();

  const real = await lastCode(request, contact);
  const wrong = real === "000000" ? "111111" : "000000";
  await page.getByLabel("6-digit code").fill(wrong);
  await page.getByRole("button", { name: "Continue" }).click();

  // Next adds its own empty route announcer with role=alert; ours is the one with text.
  await expect(page.getByRole("alert").filter({ hasText: /code/i })).toBeVisible();
  await expect(page).toHaveURL(/\/signin$/);
  await expect(page.getByLabel("6-digit code")).toHaveValue(wrong);
});
