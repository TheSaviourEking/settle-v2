import type { Clock, UnitOfWork } from "@settle/ports";

/** The worker topic for mail about the account itself. */
export const NOTIFY_ACCOUNT = "notify.account";

/** What goes in the outbox for `notify.account`, keyed `welcome:{userId}`: ids only. */
export type AccountPayload = { template: "welcome"; userId: string };

export type WelcomeNotice =
  | { send: true; to: string; template: "welcome"; data: Record<string, string> }
  /**
   * Nothing to send: no such user, no email contact (the welcome is email only), or a wallet still not ready
   * `WELCOME_WAIT_MS` after sign-up.
   */
  | { send: false; reason: "no_user" | "no_email" | "wallet_never_ready" }
  /** The wallet is not ready yet: look again in `retryInMs`. */
  | { send: false; reason: "wallet_not_ready"; retryInMs: number };

/** How long after sign-up the welcome waits for the wallet. */
export const WELCOME_WAIT_MS = 86_400_000;
/** The wallet is usually ready within seconds; after that each wait is as long as the person has waited, up to a limit. */
const FIRST_LOOK_MS = 5_000;
const LONGEST_LOOK_MS = 1_800_000;

/**
 * The welcome email, read fresh at send time. It says the link is ready, and payers are refused until the wallet is,
 * so it waits for the wallet (`pending` or `needs_review`).
 */
export async function welcomeNotice(deps: { uow: UnitOfWork; clock: Clock }, userId: string): Promise<WelcomeNotice> {
  return deps.uow.run(async (r): Promise<WelcomeNotice> => {
    const profile = await r.accounts.getProfile(userId);
    if (!profile) return { send: false, reason: "no_user" };
    const email = (await r.accounts.contactsOf(userId)).find((c) => c.kind === "email");
    if (!email) return { send: false, reason: "no_email" };
    if (profile.walletStatus !== "ready") {
      const signedUp = await r.accounts.signedUpAt(userId);
      if (!signedUp) return { send: false, reason: "no_user" };
      const waited = deps.clock.now().getTime() - signedUp.getTime();
      const left = WELCOME_WAIT_MS - waited;
      if (left <= 0) return { send: false, reason: "wallet_never_ready" };
      return { send: false, reason: "wallet_not_ready", retryInMs: Math.min(Math.max(waited, FIRST_LOOK_MS), LONGEST_LOOK_MS, left) };
    }
    // The whole name: a bank may give the surname, or a title, first.
    const name = profile.displayName.trim();
    return { send: true, to: email.value, template: "welcome", data: { username: profile.username, name } };
  });
}
