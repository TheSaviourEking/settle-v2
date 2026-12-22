import { createFakeNotifier } from "@settle/fakes";
import { createDb } from "@settle/persistence";
import type { AdminMe, AdminPage, PasskeyView } from "@settle/contracts";
import { ADMIN_URL, E2E_DB_URL, expect, test, unique } from "../helpers";
import { adminWrite, authenticator, freshAdmin, joinWith } from "./fresh";

test.use({ baseURL: ADMIN_URL });

/** The join link the fake notifier "emailed" to `email` (admin-api runs with the fake email provider in e2e). */
async function emailedLink(email: string): Promise<string> {
  const db = createDb(E2E_DB_URL, { max: 1 });
  try {
    const sent = await createFakeNotifier({ db }).sent();
    const link = sent.reverse().find((m) => m.to === email && m.template === "admin_invite")?.data["link"];
    if (!link) throw new Error(`no invite emailed to ${email}`);
    return link;
  } finally {
    await db.$client.end();
  }
}

test("an owner invites an operations admin who joins with a passkey", async ({ page, browser }) => {
  test.setTimeout(90_000);
  await freshAdmin(page, "owner", "Olu Team");
  await page.goto("/admin/team");
  await expect(page.getByRole("heading", { name: "Team and roles" })).toBeVisible();
  // The permission matrix: every permission, in the registry's order.
  const matrix = page.getByRole("table", { name: "Permissions" });
  await expect(matrix.getByRole("row")).toHaveCount(20);
  await expect(matrix.getByRole("row").nth(1)).toContainText("See users, money movements and reconciliation");
  await expect(matrix.getByRole("row").nth(19)).toContainText("Manage your own passkeys");

  const email = `noor-${unique()}@example.com`;
  await page.getByRole("button", { name: "Invite admin" }).click();
  const invite = page.getByRole("group", { name: "Invite an admin" });
  await invite.getByLabel("Name").fill("Noor Operations");
  await invite.getByLabel("Work email").fill(email);
  await invite.getByLabel("Role").selectOption("operations");
  await invite.getByLabel("Reason, saved to the audit log").fill("New operations hire, ticket HR-12");
  await invite.getByRole("button", { name: "Send invite" }).click();
  await expect(page.locator(".done-line")).toContainText(`Invite sent to ${email}. It lasts 48 hours.`);
  await expect(page.getByRole("row", { name: new RegExp(email) })).toContainText("Invited, not yet joined");

  const link = await emailedLink(email);
  expect(link).toMatch(/\/admin\/join#t=[A-Za-z0-9_-]+$/);
  const ctx = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": `10.253.${Math.floor(Math.random() * 250)}.5` } });
  const noor = await ctx.newPage();
  await authenticator(noor);
  const me = await joinWith(noor, link, "Operations");
  expect(me).toMatchObject({ name: "Noor Operations", role: "operations", email });
  await ctx.close();

  await page.reload();
  await expect(page.getByRole("row", { name: new RegExp(email) })).not.toContainText("Invited, not yet joined");
});

test("an admin adds a second passkey and revokes the first; revoking the last is refused", async ({ page }) => {
  test.setTimeout(60_000);
  const { swap } = await freshAdmin(page, "support", "Sade Keys");
  await page.goto("/admin/passkeys");
  await expect(page.getByRole("heading", { name: "Your passkeys" })).toBeVisible();
  const table = page.getByRole("table", { name: "Your passkeys" });
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(page.getByText("You can't remove your last passkey.")).toBeVisible();
  await expect(table.getByRole("button", { name: "Revoke" })).toBeDisabled();
  const first = ((await (await page.request.get("/api/admin/v1/passkeys")).json()) as AdminPage<PasskeyView>).items[0];
  if (!first) throw new Error("no passkey");

  // A second passkey, on another authenticator.
  await swap();
  await page.getByRole("button", { name: "Add a passkey" }).click();
  const add = page.getByRole("group", { name: "Add a passkey" });
  await add.getByLabel("Name").fill("Desk key");
  await add.getByRole("button", { name: "Add a passkey" }).click();
  await expect(table.getByRole("row")).toHaveCount(3);
  await expect(table.getByRole("row", { name: /Desk key/ })).toBeVisible();

  // Sign in again with the new one: revoking a passkey ends the sessions it signed in.
  expect((await adminWrite(page, "/auth/signout", {})).ok()).toBe(true);
  await page.goto("/admin/signin");
  await page.getByRole("button", { name: "Sign in with your passkey" }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await page.goto("/admin/passkeys");

  // Revoke the first.
  await table.getByRole("row", { name: new RegExp(first.label) }).getByRole("button", { name: "Revoke" }).click();
  const revoke = page.getByRole("group", { name: `Revoke ${first.label}?` });
  await revoke.getByLabel("Reason, saved to the audit log").fill("Replaced by the desk key");
  await revoke.getByRole("button", { name: "Revoke" }).click();
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(table.getByRole("row", { name: /Desk key/ })).toBeVisible();
  await expect(table.getByRole("button", { name: "Revoke" })).toBeDisabled();
  await expect(page.getByText("You can't remove your last passkey.")).toBeVisible();

  // The api refuses the last one too.
  const last = ((await (await page.request.get("/api/admin/v1/passkeys")).json()) as AdminPage<PasskeyView>).items[0];
  const refused = await adminWrite(page, `/passkeys/${last?.id ?? ""}`, { reason: "Trying the last one" }, "DELETE");
  expect(refused.status()).toBe(409);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("ADMIN_LAST_PASSKEY");
  expect(((await (await page.request.get("/api/admin/v1/me")).json()) as AdminMe).name).toBe("Sade Keys");
});
