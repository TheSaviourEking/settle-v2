import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { APIResponse, CDPSession, Page } from "@playwright/test";
import type { AdminMe, AdminRole, ConfigView } from "@settle/contracts";
import { ADMIN_URL, E2E_DB_URL, expect, unique } from "../helpers";

/**
 * Admins made for one test each. The setup's invites (`invites.ts`) are one per role and each joins once; the settings
 * and team specs need more, so they invite their own through the same `ops:admin:invite` CLI the setup runs.
 */

const INVITE_CLI = fileURLToPath(new URL("../../../../tools/ops/dist/admin-invite-cli.js", import.meta.url));

/** A new invite for `role`: the join link the CLI printed (`{ADMIN_ORIGIN}/admin/join#t=…`). Never logged. */
export function freshInvite(role: AdminRole, name: string): string {
  const email = `e2e-${role}-${unique()}@example.com`;
  const out = execFileSync(process.execPath, [INVITE_CLI, email, "--name", name, "--role", role, "--note", "e2e console tests", "--yes"], {
    env: { ...process.env, DATABASE_URL: E2E_DB_URL, ADMIN_ORIGIN: ADMIN_URL },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const link = /join link \(48 hours, once\): (\S+)/.exec(out)?.[1];
  if (!link) throw new Error(`no join link for the ${role} invite`);
  return link;
}

/**
 * A Chromium virtual authenticator on `page` (a platform passkey that verifies the user). `swap` removes it and adds a
 * new one: the next passkey created is a different credential (the browser refuses to register the same one twice).
 */
export async function authenticator(page: Page): Promise<{ swap: () => Promise<void> }> {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const add = async () =>
    (
      await cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
      })
    ).authenticatorId;
  let id = await add();
  return {
    swap: async () => {
      await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: id });
      id = await add();
    },
  };
}

/** Joins with `link` on `page`: creates the passkey and lands on the overview, signed in. */
export async function joinWith(page: Page, link: string, roleLabel: string): Promise<AdminMe> {
  await page.goto(link);
  await expect(page.getByRole("heading", { name: new RegExp(`invited you as ${roleLabel}$`) })).toBeVisible();
  await page.getByRole("button", { name: "Create your passkey" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  return (await (await page.request.get("/api/admin/v1/me")).json()) as AdminMe;
}

const LABEL: Record<AdminRole, string> = { owner: "Owner", operations: "Operations", support: "Support", read_only: "Read-only" };

/** A new admin of `role`, joined and signed in on `page` (its passkey check is fresh for 5 minutes). */
export async function freshAdmin(page: Page, role: AdminRole, name: string): Promise<{ me: AdminMe; swap: () => Promise<void> }> {
  const { swap } = await authenticator(page);
  const me = await joinWith(page, freshInvite(role, name), LABEL[role]);
  return { me, swap };
}

/** A console write as the signed-in admin on `page` (the admin api's CSRF check: Origin and x-settle-admin). */
export function adminWrite(page: Page, path: string, data: unknown, method: "POST" | "DELETE" | "PATCH" = "POST"): Promise<APIResponse> {
  return page.request.fetch(`/api/admin/v1${path}`, { method, data, headers: { origin: ADMIN_URL, "x-settle-admin": "1" } });
}

export const readConfig = async (page: Page): Promise<ConfigView> => (await (await page.request.get("/api/admin/v1/config")).json()) as ConfigView;
