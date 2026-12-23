# Settle V2: locked design language (read before designing anything)

The source of truth is the existing prototypes. **Copy their tokens, CSS and helpers rather than reinventing them:**
- settle-app.html: the app, all launch screens. It is the canonical implementation.
- settle-admin.html: the desktop ops console.
- settle-mark-v2.html: the brand, the Mark generator and the drawn coin.

## Identity
- **"Quiet Money + the Mark."** Restraint. The number is the main image. Hairlines and space. **No icons.**
- **Black and white, no accent colour.** Emphasis comes from weight, size and motion, never hue. The primary button is solid ink.
- **Light mode is "Paper":**
  - ground #E3E1DC, surface #EAE8E3, raised #F1EFEA
  - ink #1C1B18, ink-2 #55524B, ink-3 #66625A
  - line #C9C5BC, line-soft #D8D4CC
  - plus a fine grain overlay (opacity .3)
- **Dark mode:**
  - ground #0F1214, surface #15191C, raised #1C2125
  - ink #E9ECED, ink-2 #A9B0B5, ink-3 #858D93
- **The only colour is failure:** warn #A3342B in light, #F08A80 in dark, used sparingly.
- **Type: Geist only** (Google Fonts). Money uses thin 200-weight numerals with tabular figures, and amounts roll like an odometer when they change.
- **The Mark:** a deterministic hairline guilloche from `markPaths(seed,size)`.
  - For people it is seeded by username and sits in a hairline circle; it replaces avatars.
  - For payments it is seeded by the serial (e.g. STL-4Q7K-2291) and shown bare.
  - It is the logo (seed "settle").
  - It appears only where something is vouched for, never as decoration.
- **The drawn coin:** a hairline circle plus a Mark that flips in 2D. It appears only on "Stage" moments: welcome, onboarding, money arrives, sign-up done.
- **Motion:**
  - Settle curve `cubic-bezier(.22,1.28,.36,1)` for moments
  - Quiet curve `cubic-bezier(.2,0,0,1)` for everything else
  - always honour prefers-reduced-motion
- **Layout:** 4px grid. Mobile first.
- **Laptop (720px and up):** the phone layout is never just stretched or left in a narrow column at the top.
  - Signed in: a 208px menu on the left (Home, Cash out, Send, Links and requests, Settings). It is words only, no icons.
  - Home, Welcome and the payment page use two columns. Settings is a list with the open page beside it. Home and Settings need 1024px for this; from 720px to there they keep one column beside the menu.
  - Step screens (sign-in, sign-up, cash out, send) are centred in the window, with the button right after the content.
  - Amounts are typed: no keypad, a caret after the number, and Enter continues.

## Copy rules
- Plain, calm and short. No exclamation marks, no jargon.
- **No crypto words** (USDC, chain, wallet, gas, hash, blockchain, token) except behind "Paying from a crypto wallet?" on the payer side.
- **Never name providers** (no OnSwitch or Switch) in user-facing UI.
- **Every failure says where the money is,** what happens next, and that nothing is lost.
- **Fees are stated as outcomes before confirming:** "You send $100, you get ₦141,673.70". Fee example: "0.8%, set by Settle". Values are admin-configurable; 0.8% is sample data.
- **Domain:** settleme.cash. Payment links are `settleme.cash/<username>`; receipts are `settleme.cash/r/<serial>`. Never settle.me or dock.money.
- **Identity is global:** Nigeria is the first market but nothing is Nigeria-coded in the brand.
- **Sample people:** Ada (designer, Lagos), Hans Becker (Berlin client), Tunde (photographer). Sample serial STL-4Q7K-2291. Rates: payers buy at $1 = ₦1,428.85, cash-outs sell at $1 = ₦1,416.74 (real OnSwitch buy/sell gap, 2026-11-16).

## Artifact contract
- **Files:** one standalone .html file. No external resources except Google Fonts (Geist).
- **Theming:** `<title>` of 2–4 words. Tokens on :root, with dark mode both under `@media (prefers-color-scheme: dark)` guarded by `:root:not([data-theme="light"])` and under `:root[data-theme="dark"]`. Body has an explicit background. Include a light/dark toggle.
- **Layout:** works at 400px phone width with a 16px gutter and no horizontal scroll.
- **Behaviour:** no alert, confirm or prompt. Respect reduced motion. Deep-linkable with hash routing (e.g. `#screen.dark`).
- **Accessibility:** focus states, roles, labels; contrast ≥ 4.5:1 for text.

## Product facts the designs must respect (verified 2026-11-16)
- **Custody:** Settle doesn't hold money; each user has their own dollar wallet at a provider. Balances are USDC + USDT only.
- **Speed and limits:**
  - Cash-out to a Nigerian bank: median about 7 seconds end to end, rarely up to about 25 minutes.
  - Minimum $1. Quotes last 5 minutes.
- **Sends between Settle users** are on-chain and cost a small network fee, about $0.05. **The sender pays it** and sees it before confirming. Settle does not absorb it.
- **Payers can pay:**
  - (a) from a crypto wallet: USDC or USDT on supported networks only
  - (b) by **naira bank transfer** into a 30-minute single-use account, landing as dollars, behind a flag
  - (c) **"Pay with any other coin":** a payer-side conversion in the payer's own wallet, which delivers USDC. The provider is not chosen yet, so design it as a flagged option.
- **Settle is a registered company. Tiered limits:**
  - Tier 1 (bank name verified): low limits
  - Tier 2 (BVN or NIN verified): higher limits
  - Tier 3 (address or ID document): highest
  - Limits are admin-configurable. Sample values: T1 $200/day, T2 $2,000/day, T3 $10,000/day.
- **Mobile app is Expo (React Native);** web and mobile share one design language.

## The public site, as built (2026-12-22)
`apps/web/app/(site)` follows settle-site.html, except:
- **Phone menu:** it fills the window. Links at the top; Sign in and light/dark at the foot.
- **Calculator:** shows the dollars left after the fee, not naira. There is no public live rate.
- **Naira bank transfer:** marked "Coming soon". It isn't built.
- **Fees and limits:** come from the config in effect (`GET /v1/pricing`), never typed into the page.
- **Left out until the founder confirms them:** company details, custody wording, and the Terms, Privacy and Complaints pages.

## Three addresses (2026-12-22)
- **`settleme.cash`, the site:** landing page, pricing, security, payment links and receipts.
- **`app.settleme.cash`, the app:** sign-up, sign-in, recovery and everything behind sign-in.
- **`admin.settleme.cash`, the console:** staff only.
- **The site never knows who is signed in,** so its header always says "Sign in". Someone already signed in goes straight to Home.

## Messages and link previews (2026-12-22)
What Phase 9 builds differs from settle-comms.html here. The plan's decisions D1–D13 give the reasons.
- **Push** means browser push for now. On iPhone it needs Settle on the home screen, and the settings page says so. The mobile app's push comes later.
- **Money and security messages always go, at once.** Push is extra. There is no "email if push isn't seen in 2 minutes", and no admin switch for which goes first.
- **No news or marketing email,** so no switch for it.
- **The Limits switch says "When you reach your daily limit, or something would go over it",** not the drawn "close to": the close-to notice is push only, and nothing is emailed before the limit. Where push is set up the line adds "Devices with notifications on also hear when you're close."
- **With amounts hidden, a push names nobody.** The drawn hidden titles "Tunde sent you money" and "Tunde sent you a request" become "You got paid" and "You have a new request".
- **A notification opens the thing it is about:** a payment its receipt, a cash-out its activity page, a request the Requests page, the limit notice Verify or Limits.
- **Push wording settle-comms.html doesn't draw:** the slow cash-out reads "Your cash-out is taking longer", and a payment with no note leaves the note out.
- **A device's notifications belong to the sign-in that turned them on.** They stop when that sign-in ends, and when someone else signs in on the same browser.
- **They come back for the same person only.** Sign-ins end after 30 days, so when the person who turned push on in a browser signs in there again, and the browser still allows notifications, it is registered again without asking. The browser keeps one mark for this: a keyed hash made by the server, holding no username, contact or id. When anything is unsure, push stays off.
- **What forgets that choice:** switching the device off (they said no); signing out on purpose (they are leaving this browser, and the sign-out answer clears what the site stored there); notifications no longer allowed in the browser's settings (the browser withdrew it); clearing the site's data; and someone else turning push on in that browser (one choice is kept, the latest).
- **What does not forget it:** a session expiring, the session being ended from elsewhere (recovery, "It wasn't me"), since nothing comes back without a fresh sign-in as that person; and another person merely signing in, who is never registered.
- **With no email on the account, the settings page says nothing is emailed,** and points to notifications where this device can have them.
- **No request emails to people who aren't on Settle.** Requests go to usernames; anyone else gets the link from the person who made it.
- **Emails never show a balance or a payer's city.** The limit email keeps its balance line.
- **Sign-in messages give the device and time,** never a place.
- **"Recovery started" is the "your sign-in details changed" notice,** in the design's layout.
- **A refusal below the daily limit doesn't say the limit was reached.** The email says "That would go over today's limit" with what has been moved, without the large figure and without the refused amount.
- **The "You sent" subject names the recipient in full,** so a title like "Dr." never stands alone.
- **The new-address email's preheader is the short address and the time,** never the wallet's label.
- **Previews show only what the page shows.** An amount appears only for a real fixed-amount link, never from the address bar.
- **Dropped:** the one-line bio, "Say thanks" and the Paper/Dark card choice. Cards are always Paper.
- **The statement is a page in the app that prints,** not a PDF file.
- **SMS codes end with the app's own address,** so phones offer the code on the right site.
- **Drawn in settle-app.html for this:** `share`, `statement`, `home.home` with the notifications card, `settings.notify` and `recover.device`, each with its states.
- **The Home card** (`home.home.card`) sits above Activity, once there is any activity (money in or out). It is settled once, when Home first draws with some: an answer about push that comes later waits for the next visit, so Home never moves for the card and holds no place for it. It appears only where a press can work: the server has a push key and this browser has push and has not been asked. Not in an iPhone browser tab (Settings says how to add Settle to the home screen), and not once permission is granted or blocked.
- **The card's outcome stays in the card,** not in the drawn toast (the app has none): "Notifications are on for this device." A dismissed question, a refusal or a failed save says notifications aren't on.
- **"Not now" is about the browser, not the person.** It works while the browser's question is still open, and a later "Allow" then turns nothing on. It is one cookie, set by the server so that Safari keeps it, holding nothing about anyone, it survives signing out, and the next person on that browser isn't offered the card either. Settings has the switch.
