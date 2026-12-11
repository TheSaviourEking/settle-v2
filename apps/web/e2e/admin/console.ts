import type { Page } from "@playwright/test";
import { expect } from "../helpers";
import { inviteLink, type InviteRole } from "./invites";

/**
 * A Chromium virtual authenticator on `page`: a platform passkey that holds discoverable credentials and always
 * verifies the user, as Touch ID or Windows Hello would.
 */
export async function addAuthenticator(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}

/** Opens the role's invite, creates the passkey and lands on the overview, signed in. */
export async function joinAs(page: Page, role: InviteRole, roleLabel: string): Promise<void> {
  await addAuthenticator(page);
  const link = inviteLink(role);
  // The token rides in the fragment, which the browser never sends to a server.
  expect(link).toMatch(/\/admin\/join#t=[A-Za-z0-9_-]+$/);
  await page.goto(link);
  await expect(page.getByRole("heading", { name: new RegExp(`invited you as ${roleLabel}$`) })).toBeVisible();
  // The token left the address bar as the page loaded.
  expect(new URL(page.url()).hash).toBe("");
  expect(page.url()).not.toContain("t=");
  await page.getByRole("button", { name: "Create your passkey" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
}
