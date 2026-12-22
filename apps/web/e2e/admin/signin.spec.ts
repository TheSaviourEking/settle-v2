import { ADMIN_URL, BASE_URL, expect, test } from "../helpers";
import { joinAs } from "./console";

test.use({ baseURL: ADMIN_URL });

test("an invited owner joins with a passkey, signs out and signs back in", async ({ page }) => {
  // Signed out, the console sends you to sign in.
  await page.goto("/admin/users");
  await expect(page).toHaveURL(/\/admin\/signin$/);

  await joinAs(page, "owner", "Owner");
  await expect(page.getByRole("button", { name: /Olu Owner/ })).toBeVisible();

  await page.getByRole("button", { name: /Olu Owner/ }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/admin\/signin$/);
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/admin\/signin$/);

  await page.getByRole("button", { name: "Sign in with your passkey" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(page.getByText("Fee revenue")).toBeVisible();
});

test("the main host path /admin is not served", async ({ request }) => {
  // Caddy answers /admin with a 404 on the main hosts; only the external-stack run goes through Caddy.
  test.skip(!process.env["E2E_BASE_URL"], "needs the stack behind Caddy (E2E_BASE_URL)");
  const res = await request.get(`${BASE_URL}/admin`, { maxRedirects: 0 });
  expect(res.status()).toBe(404);
});
