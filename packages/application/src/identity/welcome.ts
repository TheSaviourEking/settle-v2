import type { UnitOfWork } from "@settle/ports";

/** The worker topic for mail about the account itself. */
export const NOTIFY_ACCOUNT = "notify.account";

/** What goes in the outbox for `notify.account`, keyed `welcome:{userId}`: ids only. */
export type AccountPayload = { template: "welcome"; userId: string };

export type WelcomeNotice =
  | { send: true; to: string; template: "welcome"; data: Record<string, string> }
  /** Nothing to send: no such user, or no email contact (the welcome is email only). */
  | { send: false; reason: "no_user" | "no_email" };

/** The welcome email, read fresh at send time. */
export async function welcomeNotice(deps: { uow: UnitOfWork }, userId: string): Promise<WelcomeNotice> {
  return deps.uow.run(async (r): Promise<WelcomeNotice> => {
    const profile = await r.accounts.getProfile(userId);
    if (!profile) return { send: false, reason: "no_user" };
    const email = (await r.accounts.contactsOf(userId)).find((c) => c.kind === "email");
    if (!email) return { send: false, reason: "no_email" };
    const name = profile.displayName.trim().split(/\s+/)[0] ?? "";
    return { send: true, to: email.value, template: "welcome", data: { username: profile.username, name } };
  });
}
