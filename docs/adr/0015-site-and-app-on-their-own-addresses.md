# ADR 0015: The site and the app on their own addresses

Status: accepted. Builds on ADR 0005 (sessions) and ADR 0014 (the console's own host).

## Context

The landing page, payment links and the signed-in app shared one address, so the session cookie was sent with every
request to pages anyone can open. The admin console already had its own host.

## Decision

- **Three hosts.** The site is `settleme.cash` (public pages, payment links, receipts), the app is `app.settleme.cash`
  (sign-up, sign-in, recovery, everything behind sign-in), the console stays on `admin.settleme.cash`. Payment links
  keep the short address.
- **One web app, one deployment.** Caddy sends both customer hosts to the same `web` and `api`. Which page belongs where
  is one list, `apps/web/lib/hosts.ts`; `middleware.ts` redirects a page asked for on the wrong host.
- **`WEB_ORIGIN` is the app and `SITE_ORIGIN` is the site.** With `SITE_ORIGIN` unset both are one address, as in local
  development, and nothing is redirected.
- **The session cookie stays host-only, on the app.** It is never widened to the parent domain, so the site neither
  receives it nor knows who is signed in. Its header always says "Sign in" and links to the app's `/home`.
- **The api checks the origin of each change.** Sign-in and signed-in changes are accepted only from the app; a browser can
  start a payment only from the site.
- **A name claimed on the landing page** travels to sign-up in the URL's fragment, which is not sent to any server.
- **Provider callbacks** (`PUBLIC_API_URL`) stay on the site's host, so nothing changes at the providers.

## Consequences

- Moving an environment to the split signs everyone out once.
- The light or dark choice is stored per address, so it is made separately on each.
- A new app route must be added to the list in `hosts.ts`, and its first segment must be a reserved username.
- Each environment needs one more DNS record, certificate and value in `deploy/.env`; `scripts/deploy.sh` refuses to
  start without it.
