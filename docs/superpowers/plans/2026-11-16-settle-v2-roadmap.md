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
| 5 | **Compliance, tiers and recovery** | `KycProvider` (BVN, NIN, document); Tiers 2 and 3; limits engine across directions; `ScreeningProvider` for people and addresses; account recovery with a 24-hour hold and "It wasn't me". | KYC provider choice |
| 6 | **Reconciliation and admin** | Reconciliation every 15 minutes; recon cases; two-approver adjustments; the admin console from `settle-admin.html` (users, journal, reconciliation, fees and limits, flags, audit log, roles, passkeys). | Phases 3–5 |
| 7 | **More ways to pay** | `CollectionProvider` naira bank transfer (flagged); Ethereum, BNB Chain and Solana receive; payer-side "any coin" option shell behind a flag. | Phase 6 |
| 8 | **Mobile** | Expo app at parity with web for every launch flow; SecureStore sessions; push. | Phase 4 (starts in parallel with 5–7) |
| 9 | **Comms and site** | 14 emails, SMS, push copy; marketing email through Brevo campaigns from its own subdomain, with consent and unsubscribe; link previews and share cards; marketing site from `settle-site.html`. | Notification provider choice |
| 10 | **Cutover and launch** | V1 import (freeze, on-chain opening balances, reviewed differences, two rehearsals); callback re-pointing; key escrow of V1 keys; exit-runbook rehearsal; founder's $10 smoke test; security review; go-live checklist. | Lawyer's custody answer; OnSwitch written approval |

**Rules that hold across every phase:**
- Use test-driven development throughout.
- Each phase's plan is written with the writing-plans skill, after the previous phase merges.
- No phase starts work that a pending external answer could invalidate. Those items sit in §16 of the spec and are only *wired* (as ports, flags and placeholders), never guessed.
