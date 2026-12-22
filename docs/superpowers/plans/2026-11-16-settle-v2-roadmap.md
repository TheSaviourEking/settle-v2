# Settle V2: build roadmap

**Spec:** [2026-11-16-settle-v2-build-design.md](../specs/2026-11-16-settle-v2-build-design.md)

Settle V2 is built in ten phases. Each phase gets its own detailed implementation plan, written once the phase before it has landed, so the plan argues from real interfaces rather than guesses. Every phase ends with working, tested software.

**Where the code lives (my call):** a new repository, `/Users/dev/Workspace/settle-v2`. V1 keeps deploying from `settle-prod` untouched until cutover (Phase 10). The V2 docs, spec and plans are copied into the new repo in Phase 1, Task 1.

| # | Phase | Delivers | Needs |
|---|---|---|---|
| 1 | **Foundation and first slice** ([plan](2026-11-16-settle-v2-p1-foundation-first-slice.md)) | Monorepo; contracts; ledger; outbox; ports and fakes; identity (codes, sessions, sign-up); payment links and payer intents; deposit observation on Base through `ChainObserver`; receipts with serials; OnSwitch read adapters (banks, name lookup, webhooks); api, worker and web. Proven end to end: sign up → link → money arrives → receipt, on fakes. | — |
| 2 | **Production footing** ([plan](2026-11-17-settle-v2-p2-production-footing.md)) | envelope escrow under an offline key; the OnSwitch `WalletProvider` creating real wallets; indexer address webhooks as hints; one self-managed server (Docker Compose, Caddy, Postgres with WAL-G backups); observability and redaction; staging on fakes or a separate OnSwitch account. | Hosting accounts; OnSwitch staging account (ask) |
| 3 | **Cash-out** ([plan](2026-11-19-settle-v2-p3-cash-out.md)) | Config tables (fee schedules, limit tiers, risk settings, flags) with versions; quotes with lock and drift; step-up; limits for Tier 1; the payout state machine including `funding_unknown` and `returning`; notifications for cash-out events. | Phase 2 |
| 4 | **People** ([plan](2026-11-19-settle-v2-p4-people.md)) | Send to a user (fee buffer, actual fee from the receipt); request money; trust profile; withdraw to a crypto wallet (Tier 2, screening, 24-hour cooling-off). | Phase 3; screening provider choice |
| 5 | **Compliance, tiers and recovery** ([plan](2026-12-08-settle-v2-p5-compliance-tiers-recovery.md)) **Done.** | `KycProvider` (BVN, NIN, document); Tiers 2 and 3; limits engine across directions; `ScreeningProvider` for people and addresses; account recovery with a 24-hour hold and "It wasn't me". See the notes below. | KYC provider choice (Dojah) |
| 6 | **Reconciliation and admin** ([plan](2026-12-10-settle-v2-p6-recon-admin.md)) **Done.** | Reconciliation every 15 minutes; recon cases; two-approver adjustments; the admin console from `settle-admin.html` (users, journal, reconciliation, fees and limits, flags, audit log, roles, passkeys). See the notes below. | Phases 3–5 |
| 7 | **More ways to pay** | `CollectionProvider` naira bank transfer (flagged); Ethereum, BNB Chain and Solana receive; payer-side "any coin" option shell behind a flag. | Phase 6 |
| 8 | **Mobile** | Expo app at parity with web for every launch flow; SecureStore sessions; push. | Phase 4 (starts in parallel with 5–7) |
| 9 | **Comms and site** ([plan](2026-12-22-settle-v2-p9-messages.md)) | Transactional email from one layout, SMS for codes and security notices, browser push with per-person switches and "Hide amounts", the monthly statement, link previews and share cards, marketing site from `settle-site.html` (`docs/runbooks/messages.md`). **Done**, except marketing email through Brevo campaigns from its own subdomain, with consent and unsubscribe. | Email and SMS provider accounts; push keys |
| 10 | **Cutover and launch** | V1 import (freeze, on-chain opening balances, reviewed differences, two rehearsals); callback re-pointing; key escrow of V1 keys; exit-runbook rehearsal; founder's $10 smoke test; security review; go-live checklist. | Lawyer's custody answer; OnSwitch written approval |

**Phase 5 notes** (ADR 0013, `docs/runbooks/compliance.md`):
- **Phase 4 crypto withdrawals are unblocked in production by our own sanctions list** (Phase 5, Task 7c: the worker's
  hourly copy of OFAC's SDN list), not by a vendor key. Withdrawals still ship off (`withdrawalsEnabled`); turning
  them on follows `docs/runbooks/transfers.md` section 6.
- Tier 2 is a NIN lookup plus a BVN confirmation (`tier2RequiresBvn`). The Dojah adapter's live check waits for the
  founder's keys; until they are set, real mode raises no tier and verification answers "unavailable".
- **D20 is a standing product rule: no ID is asked for up to the Tier 1 limits.** Identity is asked for only when a
  money-out is refused for a limit a higher tier would allow, or a Tier 2-only feature is opened; never at sign-up,
  as a banner, or on any receive path. Receiving is never blocked, held or delayed by missing KYC.
- After Phase 5 (V2 requirement): bind Tier 2 to possession (an OTP to the BVN phone, or a selfie match); today it is
  bound by name match only, and `ops id:release` settles disputes.

**Phase 6 notes** (ADR 0014, `docs/runbooks/reconciliation.md`, `docs/runbooks/admin.md`):
- **The chain is the truth.** Reconciliation compares each wallet's ledger holder with its on-chain USDC balance
  (the provider's balance is only a second witness), opens a case after two runs that read the subject agree, and
  never corrects money itself. A correction is an `adjustment` from a template, proposed by one admin and approved by
  another (an Owner at $100.00 or more); suspense is accounted per `wallet_surplus` case.
- **The console is a separate service** (`admin-api`, its own database login and env file) on its own host:
  `admin.settleme.cash` and `v2-staging-admin.settleme.cash`. V2 staging is now `v2-staging.settleme.cash`. Passkeys
  only; every write audited in the same transaction; BVN and NIN never shown.
- **Founder steps before the console works on an environment:** DNS for the admin host; `env/{env}.admin.env`,
  `DATABASE_ADMIN_PASSWORD` and the two admin hosts in `deploy/.env` (deploy.sh refuses early without them); until
  January, the admin block added by hand to V1's Caddyfile on the Dallas box; the first Owner with
  `pnpm ops:admin:invite`; the Sentry alert rule for `alert:true` (no Sentry access from the build).
- Not built, on purpose: auto-fix, per-user and percentage flag targeting (§10), `/webhook/history` (§7.5),
  collections reconciliation (Phase 7), customer notices of corrections.
- Open items for the final review: the console lists a held recovery only inside
  an open `not_me` case, so a recovery held after "It wasn't me" on an unfrozen account is released with the CLI.

**Rules that hold across every phase:**
- Use test-driven development throughout.
- Each phase's plan is written with the writing-plans skill, after the previous phase merges.
- No phase starts work that a pending external answer could invalidate. Those items sit in §16 of the spec and are only *wired* (as ports, flags and placeholders), never guessed.
