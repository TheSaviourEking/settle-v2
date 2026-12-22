# Settle V2 Phase 9: Messages and Link Previews Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every email, text, notification and shared link from Settle looks like Settle, says the right thing, and points at the right address.

**Architecture:** Email copy stays in `packages/contracts` and gains one HTML shell taken from the design; the web app serves the Mark, preview and share images as PNGs. Push is a new `PushSender` port with a web-push adapter, fed by its own outbox topic, so a push failure never delays an email. Phase 8's mobile app adds a second adapter behind the same port.

**Tech Stack:** As Phase 6. One new dependency, pinned exactly at install: `web-push`, in `packages/adapter-webpush` only (VAPID signing and payload encryption; we do not write that ourselves).

**Spec:** [build design](../specs/2026-11-16-settle-v2-build-design.md) §5.2 (`Notifier`), §8, §9; [roadmap row 9](2026-11-16-settle-v2-roadmap.md); [settle-comms.html](../../v2/design/settle-comms.html) (`EMAILS`, `PUSH`, `PREF`, `ogCanvas`, `shareCanvas` hold the exact copy and sizes); the `settings.notify` view of [settle-app.html](../../v2/design/settle-app.html); [LOCKED.md](../../v2/design/LOCKED.md); ADR 0013 and ADR 0015.

The marketing site in roadmap row 9 is already built (PR #10).

## Two bugs on staging this phase fixes first

1. **Every link preview image is broken.** `og:image` on a payment page is `http://localhost:3000/<username>/opengraph-image`, because no `metadataBase` is set. Seen on staging, 2026-12-22.
2. **"It wasn't me" links on staging point at V1.** `notifications.ts` has `https://settleme.cash` written into it, whatever the environment.

## Delivery: two pull requests

- **PR A, Tasks 1–7:** the bugs, emails, SMS, previews, share images. Useful without PR B.
- **PR B, Tasks 8–12:** notification settings, push, new-device notices, monthly statement.

## Decisions (controller calls; the founder can overturn them)

"FOUNDER" marks a call that needs the founder; the default given is what gets built.

| # | Decision | Why |
|---|---|---|
| D1 | **Push means browser push now;** the mobile app's push comes with Phase 8 behind the same port. | The web app launches first. It works in Chrome on Android; on iPhone only after Settle is added to the home screen, and the settings page says so. |
| D2 | **Money and security emails always go, at once.** Push is extra. The design's "email if push isn't acknowledged in 2 minutes" is not built: for `request_received` and `limit_reached`, email goes as it does today. | Browser push gives no proof a person saw anything. Guessing would lose messages. |
| D3 | **No `comms.first.*` admin flags.** | With D2 there is nothing for them to switch. |
| D4 | **FOUNDER: no "News" switch and no marketing email in this phase.** | It needs a consent record, an unsubscribe path and the `news.` subdomain, and there is no news before launch. |
| D5 | **FOUNDER: no payment-request emails to people who aren't on Settle.** Requests go to usernames only, as today. | Letting any account email any address with our name on it is a ready-made phishing tool. The person shares the link themselves. |
| D6 | **No balance and no payer's city in emails.** The limit email keeps its balance line. | A retried email would show a stale balance, inboxes are less private than the app, and we don't know the city. |
| D7 | **No location in sign-in messages:** device and time only. | We have no location source, and a wrong "near Abuja" frightens people. |
| D8 | **"Recovery started" is our `contact_changed` notice,** in the design's layout. | Phase 5 changes the contact and then holds money for a day; there is no pending stage to announce. |
| D9 | **Previews show only what the page itself shows.** Only a real fixed-amount link shows an amount. `?amount=` and `?note=` in a URL never reach the image, title or description. | Otherwise anyone could edit a URL into a fake "$5,000" card. This replaces the design's signed token. |
| D10 | **The design's one-line bio, "Say thanks" and Paper/Dark card choice are dropped.** Cards are Paper. | None of the three has a feature behind it. |
| D11 | **The statement is a page in the app, not a PDF.** It prints cleanly. | It needs no PDF renderer on the small server. |
| D12 | **SMS codes end with `@app.settleme.cash #482913`,** using the app's own host per environment. | After ADR 0015 the code is typed on the app's address; phones offer it only when the names match. |
| D13 | **FOUNDER: ZeptoMail sends email, Brevo is the fallback and sends SMS.** All three adapters exist; this is a setting. | The domain already has ZeptoMail's DNS records. The founder confirms which accounts are live. |

## Global Constraints

- No vendor names in anything a user reads. No invented facts: company details, custody wording and legal text stay out.
- Sender is `Settle <hello@settleme.cash>` for everything.
- Every email has a plain-text part with links written out. The code or amount is in the subject or preheader. At most one button. A sign-in code email has no button and no link except the footer's.
- HTML email: nested tables with `role="presentation"`, inline styles, `bgcolor` attributes, max width 600 px. No flexbox, grid, custom properties or web fonts. One `<style>` block, for `@media (prefers-color-scheme: dark)` only.
- SMS is for codes and security only, never an amount, GSM-7 characters only. A code fits one segment (160); a security notice fits two (306).
- Push titles are under 40 characters and bodies under 90; longer names and notes are cut by code point. A code is never sent by push.
- User text (names, notes, labels) is escaped in HTML and never becomes a link.
- Outbox payloads hold ids only. Contacts, names, tokens and push endpoints are never logged.
- Links: app pages use `WEB_ORIGIN`; receipts, payment links and images use `SITE_ORIGIN` (ADR 0015). No origin is written into code.
- Never move real funds. No secret is printed or committed; the founder fills env values on the server.
- Copy says "It arrived", "It's back in your balance". Times are Lagos time through `lagosTime`.
- Every PR attaches screenshots of the screens and emails it changes.

## Review Focus

1. A note or name containing `<a href>`, an emoji or 200 characters: shown as plain text, cut cleanly, in the email, the push and the preview (Tasks 2, 5, 9).
2. Someone edits `?amount=5000` onto a payment link and shares it: the preview shows no amount (Task 5).
3. A browser registers a push address on an internal host: refused, so the worker never calls it (Task 9).
4. Two people use the same browser one after the other: the second never receives the first's notifications (Task 9).
5. A payment lands at 23:59:59 Lagos time on the last day of the month: it is in that month's statement and no other (Task 12).

---

### Task 1: Draw the missing screens

**Files:** Modify the "Settle V2 Directions" artifact (`settle-app.html`); copy it to `docs/v2/design/settle-app.html`; `docs/v2/design/LOCKED.md`.

- [ ] **Step 1:** Draw, at phone and laptop size, light and dark:
  - `share`: the link, Copy, Share, and the square and story images with Save;
  - `settings.notify`: Money (locked on), Security (locked on), Requests, Limits, Monthly statement, "Hide amounts on the lock screen", and "Notifications on this device" with its off, on, blocked and iPhone "Add Settle to your home screen first" states;
  - the Home card shown once after the first payment: "Know the moment you're paid", with Turn on and Not now;
  - `statement`: one month, with its opening, in, out, fees and closing rows;
  - `notme.device`: the button, the done state and the already-signed-out state.
- [ ] **Step 2:** Record in LOCKED.md the changes from the comms design (D1–D12).
- [ ] **Step 3:** Commit `docs(design): share, notifications, statement and device screens`.

### Task 2: One email shell, with addresses passed in

**Files:**
- Create: `packages/contracts/src/notifications/{index,email,sms}.ts`, `email.test.ts`, `sms.test.ts`
- Remove: `packages/contracts/src/notifications.ts`, its contents moved into the folder with every existing template and test kept
- Modify: callers of `renderNotification`; the `render` built in `apps/{api,worker}/src/compose.ts`

**Interfaces:**
- Produces: `type MessageOrigins = { app: string; site: string }`; `renderNotification(template, data, origins: MessageOrigins): RenderedNotification`
- Produces: `emailShell(o: { origins; subject; pre; blocks: Block[]; foot: "money" | "security" | "limits" | "account" | "statement" }): { html: string; text: string }`
- Produces: `Block = eyebrow | heading | figure{symbol,value,size:56|64} | code | lede | small | rows | steps | seal{serial,size,why} | mark{seed,size} | button{label,url} | link{label,url} | panel`. Each block renders its own HTML and its own text.

- [ ] **Step 1: Write the failing tests**
  - `every template renders with no settleme.cash when origins are staging`: loop all templates with app and site on `example.test`; expect html, text and sms not to match `/https?:\/\/(app\.)?settleme\.cash/`. The support address is allowed.
  - `user text is escaped`: payer `<a href="https://evil.test">Hans</a>`; the html has no `href="https://evil.test"`.
  - `text part writes every html link out`: each `href` in the html appears in the text.
  - `at most one button`, and `a code email has no button`.
  - `every table has role="presentation"`, and `style blocks hold only the dark media query`.
- [ ] **Step 2:** Run `pnpm --filter @settle/contracts test`. Expected: FAIL.
- [ ] **Step 3:** Implement `email.ts` from the design's `eshell`, `eamt`, `ekv`, `esteps`, `eseal`, `ebtn` and palettes `PL` and `PD`. Marks are `<img>` from `{site}/m/{seed}.png?s={2×size}&t=l`, each with a dark twin swapped by the media query, `width` and `height` set, and alt text naming whose Mark it is.
- [ ] **Step 4:** Run the contracts, api and worker tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(messages): one email shell, addresses from config`.

### Task 3: The emails

**Files:** Create `packages/contracts/src/notifications/templates.ts`. Modify `apps/worker/src/handlers/notify*.ts`, `packages/application/src/{payouts/notify,compliance/notices}.ts`, `packages/application/src/identity/signup.ts`, `packages/application/src/transfers/applyTransition.ts`. Create `apps/worker/src/handlers/notifyAccount.ts` and its test, `scripts/email-preview.mjs`.

**Interfaces:**
- Consumes: Task 2's `emailShell`.
- Produces: new templates `"welcome" | "payment_sent"`; topic `notify.account` with payload `{ template: "welcome", userId }` and key `welcome:{userId}`; topic `notify.payment_sent` with payload `{ transferId }` and the transfer id as key.

- [ ] **Step 1: Write the failing tests,** one per design email, with the design's subject and preheader as the assertion:

| Template | Subject | Button or link |
|---|---|---|
| `welcome` | `Your link is ready: settleme.cash/ada` (host from `site`) | `{app}/share` |
| `payment_received` | `Hans Becker paid you $400.00` | `{site}/r/{serial}` |
| `payment_received`, `via: send` | `Tunde sent you $60.00` | `{site}/r/{serial}` |
| `payment_sent` | `You sent Tunde $50.05` (total with network fee) | `{site}/r/{serial}` |
| `cashout_done` | `₦566,696.00 is in your Kuda account` | `{app}/activity` |
| `cashout_slow` | `Your cash-out is taking a little longer` | link, `{app}/activity` |
| `cashout_returned` | `$400.00 is back in your balance` | `{app}/cash-out` |
| `limit_reached`, `identity_verified`, `verification_review`, `contact_changed`, `recovery_complete`, `account_frozen`, `withdraw_address_added`, `request_received`, `admin_invite` | unchanged | unchanged, on the right origin |

  Also:
  - `sign-up queues one welcome`, in the sign-up transaction;
  - `a phone-only account gets no welcome and the job completes`;
  - `a send queues payment_sent only once it has arrived`;
  - `a withdrawal to a crypto wallet does not queue payment_sent`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. A cash-out email has a receipt link only if the cash-out has a public receipt; otherwise it links to Activity, as in the table.
- [ ] **Step 4:** `node scripts/email-preview.mjs <dir>` writes every template as HTML, light and dark, for screenshots. Open each at 600 px and 320 px: no sideways scroll at 320.
- [ ] **Step 5:** Run contracts, application and worker tests. Expected: PASS. Commit `feat(messages): the designed emails, welcome and sent`.

### Task 4: SMS

**Files:** Modify `packages/contracts/src/notifications/sms.ts` and its test.

- [ ] **Step 1: Write the failing tests**
  - Code text is exactly `Your Settle code is 482 913. It expires in 10 minutes. Don't share it with anyone.\n\n@app.example.test #482913`, with nothing after it.
  - `every SMS is GSM-7`: loop all templates that have an SMS, with an emoji in the label and the name.
  - `a code fits 160; a security notice with a full not-me link fits 306`.
  - `no SMS contains a dollar or naira amount`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement `toGsm7(text: string): string` (drops what the set lacks; never throws) and shorten the notices to fit. The safety line is never the part that is cut.
- [ ] **Step 4:** Run. Expected: PASS. `request_received` loses its SMS, because it holds an amount: a phone-only account sees the request in the app and, after Task 9, by push.
- [ ] **Step 5:** Commit `feat(messages): SMS codes phones can fill in`.

### Task 5: Link previews that work

**Files:** Create `apps/web/app/og/u/[username]/route.tsx`, `og/l/[username]/[slug]/route.tsx`, `og/r/[serial]/route.tsx`, `apps/web/app/m/[file]/route.tsx`, `apps/web/lib/og.tsx`, `apps/web/lib/meta.ts`, and tests. Modify `app/layout.tsx`, `[username]/page.tsx`, `[username]/[slug]/page.tsx`, `r/[serial]/page.tsx`, `(site)/layout.tsx`. Remove `[username]/opengraph-image.tsx`.

**Interfaces:**
- Produces: `siteOrigin(env): string` (`SITE_ORIGIN`, else `WEB_ORIGIN`); `previewMeta(o: { title; description; image; alt; index: boolean }): Metadata`
- Produces: `GET {site}/m/{seed}.png?s=&t=l|d`, with `s` one of 40, 88, 104, 128, 144, 176 and the seed matching a username, a serial or `settle`; anything else is 404.

- [ ] **Step 1: Write the failing tests**
  - `og:image is on the site's origin` for a person, a link, a receipt and the landing page; never `localhost` when `SITE_ORIGIN` is set.
  - `?amount and ?note change nothing in the tags or the image URL` (D9).
  - `a fixed link's title is "Pay Ada Okonkwo $400.00 for Logo design"`; a closed or paid link gets the person's card.
  - `a receipt's title is "Receipt: $400.00 to Ada Okonkwo"`, with its page still `noindex`.
  - `verified words appear only when verifiedBank is true`.
  - `an unknown username, slug or serial gives the plain Settle card, 200`.
  - `a 60-character name and a note of emoji render without an error`.
  - `/m/` refuses a bad seed, size or theme with 404.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement from `ogCanvas`, 1200×630, everything that matters inside the centre 630 px. Cache headers: receipts and `/m/` are `public, max-age=31536000, immutable`; person and link images take `?v={first 12 hex of sha256 of what they show}` and are cached for a day.
- [ ] **Step 4:** Run. Expected: PASS. On the built app, fetch each `og:image` URL and check 200, `image/png` and 1200×630.
- [ ] **Step 5:** Commit `fix(web): link previews on the site's address, for people, links and receipts`.

### Task 6: Share images and the Share page

**Files:** Create `apps/web/app/(app)/share/page.tsx`, `apps/web/app/og/share/[username]/[format]/route.tsx` (`square` 1080×1080, `story` 1080×1920). Modify `(app)/home/page.tsx`, `lib/hosts.ts`, `packages/domain/src/username.ts`, `e2e/home.spec.ts`.

- [ ] **Step 1: Write the failing tests:** `share is an app path that needs a session`; `share and statements are reserved usernames`; e2e `Share opens the page, Copy copies {site host}/{username}, and Save downloads a 1080×1080 PNG`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement from `shareCanvas`. Share uses `navigator.share` with the image file where `canShare` allows files, the link alone otherwise, and Copy where there is no share sheet.
- [ ] **Step 4:** Before deploying, check no staging or V1 username is `share` or `statements`; if one exists, stop and ask the founder.
- [ ] **Step 5:** Run. Expected: PASS. Commit `feat(web): share your link as an image`.

### Task 7: Real email on staging, and PR A

**Files:** Modify `docs/runbooks/server.md`, `docs/runbooks/deploy.md`. Create `docs/runbooks/messages.md`, `docs/adr/0016-messages-and-previews.md`.

- [ ] **Step 1:** `messages.md` covers the sender's DNS (SPF, DKIM and the current DMARC `p=none`, with when to tighten it), the env values the founder fills in, turning real email on for staging (`EMAIL_PROVIDER` with `PROVIDERS=fake`; smoke addresses still go to the fake store), and an inbox check in Gmail, Outlook and iPhone Mail.
- [ ] **Step 2:** Run every suite and the browser suite; take screenshots; open PR A into `staging`.
- [ ] **Step 3 (founder):** fill in the email keys on staging, then send one of each email to their own inbox.

### Task 8: Notification settings

**Files:** Create `packages/persistence/migrations/0038_notifications.sql`, `packages/application/src/notify/prefs.ts` and its test, `apps/api/src/routes/notifications.ts` and its test, `apps/web/app/(app)/settings/notifications/page.tsx`. Modify `repos.ts`, `contracts/src/api.ts`, `(app)/settings/layout.tsx`, `notifyRequestReceived.ts`, `notifyCompliance.ts`.

**Interfaces:**
- Produces: table `notification_prefs(user_id PK, requests, limits, statement, hide_amounts, updated_at)`; no row means `true, true, true, false`.
- Produces: `GET` and `PATCH /v1/notifications` with `{ requests, limits, statement, hideAmounts }`. The shape is strict, so `money` or `security` in the body is a 400.

- [ ] **Step 1: Write the failing tests:** `no row reads as the defaults`; `requests off: the request email is skipped and the request still shows in the app`; `limits off: limit_reached is skipped, identity_verified still goes`; `money or security cannot be turned off`; `the app role can write only its own columns`.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: notification settings`.

### Task 9: Push

**Files:** Create `packages/adapter-webpush/`, `packages/contracts/src/notifications/push.ts` and its test, `packages/application/src/notify/push.ts` and its test, `apps/worker/src/handlers/notifyPush.ts` and its test, `apps/web/public/sw.js`, `apps/web/app/manifest.ts`, `apps/web/lib/push.ts`, `packages/persistence/migrations/0039_push.sql`. Modify `ports/src/providers.ts`, `config/src/env.ts`, both compose files, `routes/notifications.ts`, `apps/web/Dockerfile` (it must copy `public/`), and each site that queues a notice.

**Interfaces:**
- Produces: `interface PushSender { send(s: { endpoint: string; p256dh: string; auth: string }, m: { title: string; body: string; url: string; tag: string; urgency: "high" | "normal" | "low"; ttlSeconds: number }): Promise<Outcome<void>> }`. A 404 or 410 is `rejected("PUSH_GONE")`.
- Produces: `PushEvent = "paid" | "received" | "cashout_done" | "cashout_slow" | "cashout_returned" | "request" | "new_device" | "limit_near"`; `renderPush(event, data, { hideAmounts, origins })`
- Produces: `enqueuePush(r, { event, userId, subjectId, now })`, called in the same transaction as the email's enqueue. Topic `notify.push`, key `{event}:{subjectId}`.
- Produces: table `push_subscriptions(id, user_id, session_id, endpoint UNIQUE, p256dh, auth, created_at)`; `POST` and `DELETE /v1/notifications/push`; env `WEB_PUSH_PUBLIC_KEY`, `WEB_PUSH_PRIVATE_KEY`, `WEB_PUSH_SUBJECT`, all or none.

- [ ] **Step 1: Write the failing tests**
  - Copy: each row of the design's `PUSH` table, shown and hidden; `hidden copy contains no digit from the amount`; titles under 40 and bodies under 90 with a 60-character name.
  - `isPushEndpoint`: allows https on `fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.notify.windows.com` and `*.push.apple.com`; refuses `http:`, `https://10.0.0.1`, `https://api:4000`, `https://fcm.googleapis.com.evil.test` and any URL with a port or credentials. Checked when saving and again before sending.
  - `a revoked or expired session gets no push`; `registering an endpoint that belongs to someone else moves it to the new session`.
  - `PUSH_GONE deletes that subscription and the job completes`; `an unknown outcome on one device retries only the devices not yet sent`.
  - `slow, done and returned for one cash-out share a tag`, so the later one replaces the earlier.
  - `a dead push job never touches the email`; `with no keys set, nothing is queued and the settings page hides the switch`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. `limit_near` queues once per Lagos day when a money-out takes the day's total to 90% or more of the limit, only if Limits is on; it has no email. `sw.js` opens only same-origin paths and otherwise opens `/home`. Permission is asked for only after a press, never on load.
- [ ] **Step 4:** Run. Expected: PASS. In Chrome against the test stack: turn it on, pay the link, see the notification, press it, land on the right page.
- [ ] **Step 5:** Commit `feat: push notifications in the browser`.

### Task 10: The Home card

**Files:** Modify `apps/web/app/(app)/home/page.tsx`, `e2e/home.spec.ts`.

- [ ] **Step 1: Write the failing e2e tests:** `the card shows after the first payment and not before`; `Not now hides it for good on this browser`; `it never shows when permission is already granted or blocked, or push is unsupported`.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS. **Step 5:** Commit `feat(web): offer notifications after the first payment`.

### Task 11: New-device sign-in notice

**Files:** Create `packages/persistence/migrations/0040_devices.sql`, `packages/application/src/identity/devices.ts` and its test, `packages/domain/src/device.ts` and its test, `apps/web/app/not-me/device/page.tsx`. Modify `identity/issue.ts`, `routes/{auth,signup,recovery,notMe}.ts`, `handlers/notifySecurity.ts`.

**Interfaces:**
- Produces: cookie `settle_device` (32 random bytes, HttpOnly, Secure, SameSite=Lax, 1 year, host-only on the app); table `user_devices(user_id, device_sha256, first_seen_at)`; column `sessions.not_me_sha256`.
- Produces: `describeDevice(userAgent: string): string`, for example `Chrome on Android`; `a new device` when unsure.
- Produces: `deviceToken(secret, sessionId)`, an HMAC of `device:{sessionId}`; `POST /v1/not-me/device { token }` revokes that one session.

- [ ] **Step 1: Write the failing tests:** `the first device of an account sends nothing`; `an account with no device rows yet sends nothing` (so the rollout doesn't alarm everyone); `a second device sends email and push, and the push skips the new session itself`; `the same browser signing in again sends nothing`; `the token signs out only that session, twice is fine, and a contact-change token is refused here and the reverse`; `the token never reaches a log`.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. Subject: `New sign-in to Settle on Chrome on Android`. The page acts only on a press, never on load, because mail scanners open links. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat: tell people about a new sign-in`.

### Task 12: Monthly statement, docs and PR B

**Files:** Create `packages/application/src/statements/`, `apps/api/src/routes/statements.ts`, `apps/worker/src/loops/statements.ts`, `apps/worker/src/handlers/notifyStatement.ts`, their tests, and `apps/web/app/(app)/statements/[month]/page.tsx`. Modify `lib/hosts.ts`, `docs/runbooks/messages.md`, the roadmap's row 9.

**Interfaces:**
- Produces: `statementFor(r, userId, month: "YYYY-MM"): Promise<{ opening; paidIn: { count; total }; receivedFromPeople; cashedOut; sent; withdrawn; networkFees; adjustments; closing }>`, all in micros from the ledger; `GET /v1/statements/:month`.

- [ ] **Step 1: Write the failing tests**
  - `opening plus in minus out equals closing`, as a property test over random journals, and `closing equals the next month's opening`.
  - `23:59:59.999 Lagos belongs to the month, 00:00:00.000 to the next`.
  - `a returned cash-out nets to nothing`; `an adjustment appears as its own row, never hidden in another`.
  - `the loop queues each person once per month, across restarts and two workers` (key `statement:{userId}:{month}`), from 08:00 Lagos on the 1st, and catches up if the worker was down.
  - `someone with no movement that month gets none`; `statement off sends none, and the page still works`.
  - `the current month and a month before the account existed are 404`.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement: subject `Your October statement`, preheader `$3,240.00 in, $2,815.05 out. Closing balance $1,848.45.`, button to `{app}/statements/2026-10`. The loop queues in batches of 200 a minute, so it stays within the email provider's limits. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Finish the docs: push keys (how to generate them on the server, and that changing them signs every device out of push), the roadmap row, and what Phase 8 plugs into. Run everything, take screenshots, open PR B into `staging`.

## What the founder needs to do

- Confirm D4, D5 and D13, or change them.
- Before real email: the sending accounts' keys, filled in on the server.
- Before real SMS: ask the SMS provider about registering the sender name "Settle" for Nigeria. Approval is outside our control, so ask early. Email codes work without it.
- Before push: generate the push keys on the server with the runbook's command.
