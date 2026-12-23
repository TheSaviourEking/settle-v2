import type { Clock, NotificationPrefs, Repos, UnitOfWork } from "@settle/ports";

export type { NotificationPrefs } from "@settle/ports";

/** What a person who has changed nothing gets. */
const DEFAULTS: NotificationPrefs = { requests: true, limits: true, statement: true, hideAmounts: false };

/**
 * The person's switches, inside the caller's transaction. A sender reads them when it sends, not when it queues.
 * Money and security messages have no switch.
 */
export async function prefsOf(r: Repos, userId: string): Promise<NotificationPrefs> {
  return (await r.accounts.getNotificationPrefs(userId)) ?? DEFAULTS;
}

export async function getNotificationPrefs(deps: { uow: UnitOfWork }, userId: string): Promise<NotificationPrefs> {
  return deps.uow.run((r) => prefsOf(r, userId));
}

/** Whether the account has an email contact: the messages behind the switches go nowhere else. */
export async function hasEmailContact(deps: { uow: UnitOfWork }, userId: string): Promise<boolean> {
  return deps.uow.run(async (r) => (await r.accounts.contactsOf(userId)).some((c) => c.kind === "email"));
}

/** Changes only the switches given; returns them all. */
export async function setNotificationPrefs(deps: { uow: UnitOfWork; clock: Clock }, userId: string, change: Partial<NotificationPrefs>): Promise<NotificationPrefs> {
  return deps.uow.run((r) => r.accounts.setNotificationPrefs(userId, change, deps.clock.now()));
}
