# ADR 0016: Messages and link previews

Status: accepted. Builds on ADR 0015 (the site and the app on their own addresses).

## Context

Emails were plain and unlike the app, SMS codes could not be filled in by a phone, and a Settle link pasted into a chat
showed no picture. Messages about money are also what people who steal accounts imitate.

## Decision

- **One place for the words.** Every email and SMS is rendered in `packages/contracts/src/notifications`, as plain
  functions with no template service, so they are tested like other code.
- **SMS is for codes and security only.** It carries no amount and no text a person typed: an attacker can choose a
  wallet's label, and it must not appear inside our own warning. Email keeps such text, escaped.
- **No marketing email, and no request email to people without an account.** Someone asked for money by a link hears of it from
  the person asking.
- **Links come from the environment.** The app's and site's addresses are passed to the renderer; no address is written
  into the templates, so staging never links to production.
- **Messages claim only what we know.** A receipt says "Receipt", not "Verified". A cash-out's number is a "Reference",
  and nothing says a bank statement will show it.
- **Notices go through the outbox**, written in the same transaction as the event, with two exceptions. The limit
  notice (`limit_reached`) is written in a transaction of its own, after the confirm has committed or a refusal has
  rolled back (`noteLimitReached` in `packages/application/src/compliance/limits.ts`). Admin invites are not queued:
  the console emails them directly (`emailOnlyNotifier` in `apps/api/src/compose.ts`).
- **Some notices wait.** The notice to a sender waits up to 10 minutes for the receipt so it can link to it, then goes
  without. The welcome says the link is ready, so it waits for the wallet, and is not sent if the wallet is still not
  ready 24 hours after sign-up. An account with no email completes the job quietly.
- **Pictures are drawn by the web app** at `/og/*` (previews) and `/m/*` (Marks for email), with fonts from the repository
  and no request to an outside host. A cap per process turns extra requests away.
- **Dates in messages and on receipts are Lagos dates.**

## Consequences

- A person who signed up by phone alone hears of a payment only in the app, until push notifications exist.
- Emoji and separate tone marks are missing from pictures, because drawing them would mean fetching fonts from outside.
- The cap on drawing is per process, not per visitor. A per-visitor limit needs a Caddy build with a rate limiter.
- Email depends on DNS that lives outside this repository; [messages.md](../runbooks/messages.md) lists the checks.
- `share` and `statements` are now reserved usernames. An account that already holds one must be dealt with before a deploy
  ([deploy.md](../runbooks/deploy.md)).
