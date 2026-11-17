# Settle V2 — Vision

*Status: draft for review · 2026-11-16*
*Builds on [../product-vision.md](../product-vision.md) (the V1 opportunity map). Where the two disagree, this document wins for V2.*

---

## 1. Why V2

Settle V1 proved the idea: a Nigerian freelancer can share a link, get paid in digital dollars by anyone in the world, and cash out to their bank. It was built fast, as a single Next.js web app.

V2 exists because Settle is becoming **more than one website**. A mobile app is coming, and both it and the web app need one real backend behind them. V1 can't be that backend:

- It has no server-side identity. Logins, cash-outs and transfers trust whatever the browser sends.
- Money rules are scattered across webhook handlers, browser code and server actions, and a balance is a number that gets edited rather than a ledger that gets added to.
- Every new feature arrives as a flag on top of the last one.

V2 is a rebuild of the product. We understand every journey, redesign it properly, and build it on a foundation that web, mobile, and whatever comes after can all trust.

## 2. What Settle is

> **Get paid by anyone, anywhere. Keep it in dollars, or cash out in seconds.**

Settle gives you a **dollar account** and a **permanent payment link**. Your bank account is your identity. There are no passwords, no seed phrases, and no crypto vocabulary. People pay you from wherever they are, and you keep the dollars or move them to your local bank whenever you want.

**Who it's for (first):** freelancers, creators and small businesses in Nigeria who get paid by people abroad or by people who hold stablecoins. Today that means slow, expensive wires, or juggling exchanges, P2P traders and a Binance UID pasted into WhatsApp.

**The real competitor** is not another fintech. It's that WhatsApp message with a wallet address in it. Settle has to be faster, safer and more trustworthy than that habit.

## 3. A day with Settle

**Morning.** Ada, a designer in Lagos, finishes a logo for a client in Berlin. She sends one link: `settleme.cash/ada?amount=400&note=Logo`.

**Noon.** Her phone buzzes: **"Hans paid you $400 · Logo."** She sees no chain, no hash, and no "USDC", just a name, an amount and a note. Hans paid from whatever wallet he had, and Settle handled the rest.

**Afternoon.** She keeps $300 in dollars, because the naira moved again this month. She sends $50 to `@tunde` for the photos he shot, and it arrives as fast as a text.

**Evening.** She cashes out $50 for rent. The naira is in her bank in 40 seconds, at the rate she was shown, with the fee stated before she confirmed. If anything fails, the money is back in her balance before she has time to worry, along with a plain explanation. She never needs to open a support ticket.

**Months later.** Ada's link is her storefront. Her clients across Africa pay her the same way, and she spends straight from her dollar balance.

*Every design and engineering decision in V2 should make this day more true.*

## 4. One product that the great builders would all recognize

Each of these builders would see a different Settle. V2 is designed so that all of them would be right, as **layers** rather than five separate products.

| Layer | What it feels like | The lens |
|---|---|---|
| **Core** | Share link → get paid → cash out. Flawless. | **Jobs & Ive**: radical simplicity, and the *moment money arrives* as the emotional center. **Shola Akinlade / Paystack**: payouts that never fail silently, and trust built through reliability. |
| **People** | Usernames, send to anyone, request money | **Jack Dorsey**: the `$cashtag` instinct. Sending money should feel like sending a message. |
| **Dollars** | Hold, save, earn; a hedge against naira | **Brian Armstrong**: stablecoins doing their real job for people in high-inflation economies, without them knowing it's crypto. |
| **Business** | Invoices, storefront links, checkout, API | **Patrick & John Collison**: increase the GDP of the internet, and be how African businesses get paid by the world. |
| **Everything** | Card, spending, more countries, payroll, credit | **Elon Musk**: the "everything account" (X.com, then X Money) for the next billion users. |

**The tension we have to hold:** each layer only works if the one beneath it is perfect. V1 tried to grow sideways with flags (16-chain pickers, AI rules, half-built cash-in) before the core was solid. V2 grows **upward**. The surface stays as simple as Jobs would demand while the depth grows underneath.

## 5. V2 launch scope (proposed)

V2 launches the **Core** and **People** layers. The other layers are designed for (in the data model, the ledger and the API) but not built.

**Core**
- Sign up with a bank account: name verified with the bank, username chosen, wallet created.
- Sign in with a code, the same way on web and mobile.
- Your payment page and link, including amount, note and expiry for invoice-style links.
- Getting paid: the payer sees who they're paying, how to pay, and clear confirmation when it's received.
- Your dollar balance and history.
- Cash out to your bank, with the rate and fee upfront, fast payout, and calm automatic recovery when something fails.
- Receipts: a shareable proof of payment.
- Notifications: "You got paid", "Cash-out complete", "Cash-out failed, your money is back".
- Admin and operations console: users, money movements, reconciliation, provider health, **settings and feature flags**.

**Admin-controlled configuration (decided).** Fees and feature flags are set by admins in the console, not hard-coded or held in environment variables.
- **Fees:** stored in the database, versioned and effective-dated (a change applies now or at a scheduled time, and the history is kept). Every change is audit-logged with who, when, the old value and the new value. A quote locks the fee and rate the user saw, and each ledger entry records the fee actually applied. Fee changes need explicit confirmation.
- **Feature flags:** each has a typed definition (on/off, a number, or a choice from a list) with a default. Admins can switch a flag on globally, for named users, or for a percentage rollout. Flags are evaluated on the server, and clients receive the resolved values from the API.
- **Clients never hard-code a fee, limit or flag.** The shapes of all settings live in the shared contracts package.
- The prototypes' 0.8% fee is sample data only.

**People**
- Send dollars to another Settle user by username.
- Request money from someone.
- *Candidate:* get paid before you sign up (funds held against a reserved username; see V1 vision 2.1).
- *Candidate:* a trust profile on your payment page (member since, payments received, verified bank).

**Custody (unresolved, blocks launch).** OnSwitch, our provider, runs the wallets, but it markets them as *non-custodial*: creating a wallet hands the private key to the platform "for custody and signing", and V1 stores those keys (encrypted) for every user. OnSwitch can also sign transfers itself and re-export keys. So control of user funds is shared between Settle and OnSwitch, and "Settle doesn't hold money" is not yet true in law or in code. See docs/v2/onswitch-capabilities.md §7.
- Before launch we need, in writing from OnSwitch, who the legal custodian is and whether platforms can opt out of receiving keys, plus legal advice on whether Settle's model needs its own registration in Nigeria.
- Whatever the answer, V2 never keeps wallet private keys in the application database. If keys must be held, they live in a dedicated key-management service, and no app code path can read them.
- The V2 ledger is Settle's **record** of money held in OnSwitch wallets. It never creates a balance; every entry traces to an OnSwitch event or an instruction we sent, and reconciliation proves the record matches.
- A Settle-to-Settle send is an OnSwitch wallet-to-wallet transfer, not an internal ledger move.
- OnSwitch's Terms limit acting "on behalf of" other businesses without approval. Per-user wallets and payouts to users' own banks need OnSwitch's written approval.
- Settle earns through fees. OnSwitch now pays the developer fee automatically to a recipient address on each transaction.
- The ledger records which provider holds each account, so a second provider, or a licence of our own later, means adding a holder, not rewriting the ledger.

**Decisions, 2026-11-16 (founder):**
- **Company:** Settle is a registered company.
- **Tiered limits:**
  - Tier 1: bank-name verified
  - Tier 2: BVN or NIN
  - Tier 3: ID document and address
  - Limits are set in the admin console. OnSwitch does no end-user KYC, so Settle runs it through a Nigerian identity provider; which provider is still open.
- **Sends between Settle users:** these are on-chain wallet transfers, and **the sender pays the network fee** (about $0.05 today, from OnSwitch's fee estimate). It is shown before confirming. Settle does not absorb it.
- **Accept any crypto:** the goal is any coin. OnSwitch only handles stablecoins: USDC/USDT, plus cNGN for cash-out. Live quotes for ETH, BTC, SOL, BNB, TRX, POL and WETH are all refused, and Tron USDT swaps fail. Other coins therefore need a **payer-side conversion** in the payer's own wallet that delivers USDC, so Settle never trades on a user's behalf. The provider is not chosen; it ships behind a flag. Paying by **naira bank transfer** (OnSwitch onramp into the user's wallet) is also a launch option behind a flag.
- **Account recovery** is in launch scope:
  - re-verify the bank account plus an identity check
  - set a new contact
  - a 24-hour hold before money can leave
  - an "It wasn't me" path for the old contact
- **Mobile:** Expo (React Native) in the monorepo.
- **To design next:** recovery, limits and verification, emails, push, SMS, link previews and share cards, and the marketing site.

**Domain (decided): settleme.cash.** Payment links are `settleme.cash/<username>`, receipts are `settleme.cash/r/<serial>`. settle.me and dock.money are not ours and must not appear anywhere.

**Moving off V1 (decided):** V2 gets its own database. At switchover, a rehearsed import moves every user, their existing wallet, and an opening ledger entry matching their real balance. V1 stays live until then, and links and deposit addresses keep working through the switch.

## 6. Design goals

These guide the design language and every screen:

1. **One number.** Your balance in dollars. "You send $100 → you get ₦138,100." Rates, fees and routes are shown only as the outcome.
2. **No crypto words.** Not "USDC", "chain", "wallet", "gas" or "hash", unless a payer explicitly needs them to send funds. Even then they're tucked behind "Paying from a crypto wallet?".
3. **The moment money arrives is the hero.** Getting paid should feel like an event, the best moment in the app.
4. **Calm under failure.** Every failure state says what happened, that the money is safe, and what happens next, with no blame and no jargon. Recovery is automatic wherever possible.
5. **Trust you can see.** A verified name, a real bank, a clear receipt and a consistent identity. A payer meeting Ada for the first time should feel safe.
6. **Built for how people actually share.** Every link should look like a payment card in a WhatsApp preview. Pages should load in under 2 seconds on 3G. Sharing should be the primary action. Nigeria is the first market, but Settle's identity is global and never coded to one country.
7. **Mobile first, everywhere.** The web app and the mobile app share one design language and one set of flows, adapted to each platform, not built twice differently.
8. **Progressive depth, not feature flags.** Power features (chain choice, rate detail, automation) live one level down, never in the main path.
9. **Light and dark, both first-class.**

## 6a. Design direction (decided 2026-11-16)

**Quiet Money plus the Mark.** Quiet Money's radical restraint is the base: the number is the main image, there are no icons, there is one accent, and hairlines and space do the rest. When money arrives, the digits roll and settle.

The **Mark**, adapted from the Sovereign exploration, is Settle's signature: a deterministic hairline pattern generated from a payment's serial or a person's username.
- It is the seal on every receipt. The payer's copy and the receiver's copy show the same mark.
- It is each person's identity on their payment page and link preview.
- It draws itself under the amount at the moment money arrives.
- It is Settle's logo.
- It appears only where something is being vouched for, and never as decoration.

Explorations were Quiet Money, Lagos Pulse and Sovereign. Lagos Pulse was set aside because Settle's identity must be global, not national.

**Palette (decided 2026-11-16): black and white, no accent colour.**
- **Light mode is "Paper":** a matte stone ground (#E3E1DC), surfaces #EAE8E3 and #F1EFEA, ink #1C1B18, with a very fine print grain overlay so it reads as printed card rather than glossy glass.
- **Dark mode** is near-black #0F1214 with ink #E9ECED.
- **Emphasis** comes from weight, size and motion, never hue. The primary action is a solid ink button: black in light, light ink in dark.
- **Only exception:** the semantic failure colour, used sparingly.
- **Explored and rejected:** ultramarine/lavender, lemon, cobalt, emerald, brass, vermilion and teal accents, and the aluminium, fog and dusk grounds.

**Update, same day: the coin is drawn, not rendered.** The founder preferred the monochrome hairline version (the Mark inside a thin circle) over the solid 3D blue coin, which read as a foreign material in a line-drawn system. Final rule: the "coin" is line art in ink, a hairline circle with a Mark inside, in the same pen as numerals and dividers. It keeps the behaviours below (touchable flip on welcome, and a flip to reveal the payment's Mark when money arrives), but has no fill, no shading and no 3D material. The accent stays reserved for money arriving and primary actions.

*Superseded by the update above:* **The Settle coin (decided 2026-11-16).** Stage moments (welcome, onboarding, money arriving) get their energy from ONE hero object: a faceless, precise ultramarine coin with a reeded edge and Settle's Mark engraved on its face.
- It can be touched: drag to spin it, with momentum.
- When money arrives, it flips to reveal that payment's Mark engraved on its back, with the serial lettered around the rim.
- It never appears as decoration and stays out of Instrument screens.

A cartoon mascot ("Tally") was explored and set aside. Code-drawn characters could not reach the polish bar, and the extra Stage clutter (tape, handwriting, tickers) diluted Quiet Money's precision. If a character returns later, it is commissioned from a professional illustrator or 3D artist, based on the coin.

## 7. Anti-goals

V2 has failed, even if it technically works, if:

- A user ever sees a balance that's wrong, or money that "disappears" with no explanation.
- Getting paid requires the payer or the receiver to understand crypto.
- We ship a layer before the one beneath it is flawless.
- Web and mobile drift into two different products.
- We need feature flags to hide half-finished features from users.
- Support tickets are the main way users find out what happened to their money.

## 8. Lessons from V1 that V2 must not repeat

- **Identity:** every request is authenticated on the server, and identity comes from a signed session or token, never from the client.
- **Money is a ledger, not a number:** balances are derived from append-only, balanced entries. Every money movement is idempotent and safe to retry or deliver twice.
- **One place for rules:** business rules live in the domain layer, not in pages, webhook handlers or browser code.
- **Privacy:** public pages show only what a payer needs (name, username, how to pay), never account numbers, emails, balances or internal IDs.
- **Provider-agnostic:** OnSwitch is the first provider, not the shape of the system. Never name providers in the UI.

## 9. Foundation (decided)

- A TypeScript monorepo (pnpm workspaces + Turborepo).
- `apps/api` is the single backend for web and mobile.
- `apps/web` is the web client.
- `apps/worker` runs async jobs, webhook processing and reconciliation.
- Shared packages: contracts/validation, domain, persistence, UI, config and observability, with enforced dependency directions.
- PostgreSQL is the source of truth. Work is persisted in a database outbox, and every consumer is safe under retries, duplicates and reordering.
- Architecture decisions are recorded as ADRs.

## 10. Open questions

- **Sending to another Settle user:** an instant internal ledger move (free, and on-chain only when needed) or an on-chain transfer each time, as in V1?
- **Get paid before sign-up and trust profiles:** in the launch scope or not?
- **Countries:** Nigeria only at launch?
