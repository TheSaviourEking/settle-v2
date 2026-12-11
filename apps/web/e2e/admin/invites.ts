import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The console invites the e2e setup writes (`setup.mjs`, through `ops:admin:invite`): one join link per role, new
 * admins every run. Each link joins once, so each is used by exactly one test.
 */
export const ADMIN_INVITES_FILE = join(tmpdir(), "settle-e2e-admin-invites.json");

export type InviteRole = "owner" | "operations" | "support";

/** The join link for `role`, as the CLI printed it (`{ADMIN_ORIGIN}/admin/join#t=…`). */
export function inviteLink(role: InviteRole): string {
  const links = JSON.parse(readFileSync(ADMIN_INVITES_FILE, "utf8")) as Record<InviteRole, string>;
  const link = links[role];
  if (!link) throw new Error(`no ${role} invite in ${ADMIN_INVITES_FILE}: run the e2e setup`);
  return link;
}
