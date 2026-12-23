/** The security notices' queue. Apart from the flows that write to it, so none of them imports another for it. */

/** The worker topic for security notices (email and SMS). One message per channel, so a retry never repeats the other. */
export const NOTIFY_SECURITY = "notify.security";

/**
 * What goes in the outbox for `notify.security`: ids, times and the channel only, never a contact, a name or a token.
 *  - `withdraw_address_added` goes to the account's current contacts.
 *  - The recovery notices name a contact change: `contact_changed` and `account_frozen` go to the contacts it
 *    replaced, `recovery_complete` to its new contact (read from the change, never the account's contacts now).
 *  - `account_unfrozen` names the unfreeze by its time. It goes to the contacts the account has when it is sent, which
 *    may be a day later, so its channel (email, else SMS) is chosen then too.
 *  - `new_sign_in` names the session: the device, the time and the link's token are read and derived when it is sent.
 */
export type SecurityPayload =
  | { template: "withdraw_address_added"; userId: string; addressId: string; channel: "email" | "sms" }
  | { template: "contact_changed" | "recovery_complete" | "account_frozen"; changeId: string; channel: "email" | "sms" }
  | { template: "account_unfrozen"; userId: string; unfrozenAt: string }
  | { template: "new_sign_in"; sessionId: string; channel: "email" };
