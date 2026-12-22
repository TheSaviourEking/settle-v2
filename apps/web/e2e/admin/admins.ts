import type { Browser, Locator, Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ADMIN_URL, E2E_DB_URL, expect, unique } from "../helpers";
import { addAuthenticator } from "./console";

/** The roles a fresh console admin can have, and the label the join page shows. */
const LABEL = { owner: "Owner", operations: "Operations", support: "Support" } as const;
export type FreshRole = keyof typeof LABEL;

const INVITE_CLI = fileURLToPath(new URL("../../../../tools/ops/dist/admin-invite-cli.js", import.meta.url));

/**
 * A new console admin for this test alone: invited through `ops:admin:invite` (as the setup invites its three, and as
 * an operator would), then joined with a passkey in a page of its own. The setup's invites each join once and the
 * Task 17 specs use them, so the money specs, which need several admins of one role, mint their own.
 */
export async function freshAdmin(browser: Browser, role: FreshRole, name: string): Promise<Page> {
  const out = execFileSync(process.execPath, [INVITE_CLI, `e2e-${role}-${unique()}@example.com`, "--name", name, "--role", role, "--note", "e2e console money tests", "--yes"], {
    env: { ...process.env, DATABASE_URL: E2E_DB_URL, ADMIN_ORIGIN: ADMIN_URL },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const link = /join link \(48 hours, once\): (\S+)/.exec(out)?.[1];
  if (!link) throw new Error(`no join link for the ${role} invite`);
  const ctx = await browser.newContext({ baseURL: ADMIN_URL });
  const page = await ctx.newPage();
  await addAuthenticator(page);
  await page.goto(link);
  await expect(page.getByRole("heading", { name: new RegExp(`invited you as ${LABEL[role]}$`) })).toBeVisible();
  await page.getByRole("button", { name: "Create your passkey" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  return page;
}

/**
 * Fills a confirm in place with its reason and presses its button. When the admin's last passkey check is over five
 * minutes old the confirm first asks "Confirm it's you": the page's authenticator answers it.
 */
export async function confirmWith(confirm: Locator, reason: string, button: string): Promise<void> {
  await confirm.getByLabel("Reason, saved to the audit log").fill(reason);
  const passkey = confirm.getByRole("button", { name: "Use your passkey" });
  if (await passkey.isVisible()) {
    await passkey.click();
    await expect(passkey).toHaveCount(0);
  }
  await confirm.getByRole("button", { name: button, exact: true }).click();
}
