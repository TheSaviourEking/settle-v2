import type { AuditRowView, AdminPage } from "@settle/contracts";
import { ADMIN_URL, BASE_URL, createUser, expect, lastCode, newContact, newUsername, pay, test } from "../helpers";
import { joinAs } from "./console";

test.use({ baseURL: ADMIN_URL });

/** A Nigerian mobile number only this test holds. */
const newPhone = (): string => `+23480${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;

test("support reveals a phone with a reason and sees it in the audit log", async ({ page, browser }) => {
  const customer = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { "x-forwarded-for": `10.250.${Math.floor(Math.random() * 250)}.7` } });
  const phone = newPhone();
  const username = newUsername();
  await createUser(customer.request, phone, username);
  await customer.close();

  await joinAs(page, "support", "Support");
  await page.goto(`/admin/users/${username}`);
  await expect(page.getByText(`@${username}`).first()).toBeVisible();
  // Support may not freeze.
  await expect(page.getByRole("button", { name: "Freeze user" })).toHaveCount(0);
  await expect(page.getByText(phone)).toHaveCount(0);

  await page.getByRole("button", { name: "Reveal phone" }).click();
  const confirm = page.getByRole("group", { name: "Reveal phone?" });
  await confirm.getByRole("button", { name: "Reveal" }).click();
  await expect(confirm.getByRole("alert")).toHaveText("Add a reason. Every change in the console says why.");
  const reason = "Caller asked to confirm the phone on file";
  await confirm.getByLabel("Reason, saved to the audit log").fill(reason);
  await confirm.getByRole("button", { name: "Reveal" }).click();
  await expect(page.getByTestId("revealed-phone")).toHaveText(phone);

  const audit = (await (await page.request.get("/api/admin/v1/audit")).json()) as AdminPage<AuditRowView>;
  const row = audit.items.find((r) => r.action.startsWith("pii:reveal") && r.reason === reason);
  expect(row?.who).toEqual({ name: "Sade Support", role: "support" });
});

test("operations freezes a user and the user's cash-out confirm is refused", async ({ page, browser }) => {
  test.setTimeout(120_000);
  // The customer, funded, with a cash-out quoted and its step-up code in hand.
  const customer = await browser.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { "x-forwarded-for": `10.251.${Math.floor(Math.random() * 250)}.9` } });
  const cpage = await customer.newPage();
  const contact = newContact();
  const username = newUsername();
  const used = await createUser(cpage.request, contact, username);
  await pay(cpage, username, "Hans Becker", "100000000");
  await cpage.goto("/home");
  await expect(cpage.getByTestId("balance").getByRole("img", { name: "$100.00" })).toBeVisible({ timeout: 30_000 });
  const headers = { origin: BASE_URL };
  const options = (await (await cpage.request.get("/api/v1/cashout/options")).json()) as { bankAccounts: { id: string }[] };
  const q = await cpage.request.post("/api/v1/cashout/quotes", { data: { amountUsd: "20000000", bankAccountId: options.bankAccounts[0]?.id }, headers });
  expect(q.ok()).toBe(true);
  const { id: quoteId } = (await q.json()) as { id: string };
  expect((await cpage.request.post("/api/v1/step-up/code", { data: { purpose: "cash_out", subjectId: quoteId }, headers })).ok()).toBe(true);
  const code = await lastCode(cpage.request, contact, used);

  // Operations freezes them from the console.
  await joinAs(page, "operations", "Operations");
  await page.goto(`/admin/users/${username}`);
  await page.getByRole("button", { name: "Freeze user" }).click();
  const confirm = page.getByRole("group", { name: /^Freeze / });
  await confirm.getByLabel("Reason, saved to the audit log").fill("Customer asked us to hold the account");
  await confirm.getByRole("button", { name: "Freeze user" }).click();
  await expect(page.locator(".uhead .chip")).toHaveText("Frozen");
  await expect(page.getByRole("button", { name: "Unfreeze user" })).toBeVisible();

  // The confirm is refused; they can still sign in and see their balance.
  const done = await cpage.request.post("/api/v1/cashouts", { data: { quoteId, code }, headers });
  expect(done.ok()).toBe(false);
  expect(((await done.json()) as { error: { code: string } }).error.code).toBe("ACCOUNT_FROZEN");
  expect((await cpage.request.get("/api/v1/me")).ok()).toBe(true);
  await customer.close();
});
