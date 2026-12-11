# ADR 0014: Reconciliation, adjustments and the admin console

Status: accepted for Phase 6 (Reconciliation and admin). Covers the decisions of the Phase 6 plan
(`docs/superpowers/plans/2026-12-10-settle-v2-p6-recon-admin.md`, D1 to D29) that change the architecture, with the
pre-flight rulings P1 to P21 and the rulings made during the build. Builds on ADR 0002 (ledger), ADR 0004 (unknown
outcomes), ADR 0005 (sessions), ADR 0007 (config), ADR 0009 (field encryption) and ADR 0013 (identity and recovery).
The procedures are in `docs/runbooks/reconciliation.md` and `docs/runbooks/admin.md`.

## Context

Until Phase 6, nothing compared the ledger with where the money actually is, a payout or send in `needs_review` had
no way to be corrected, and every compliance decision was a CLI command or hand-written SQL on the box. Phase 6 adds
the check (reconciliation), the only way to correct money (adjustments, made by two people), and the console that
staff use for both and for the Phase 5 compliance work. All three touch money or personal data, so each takes the
fail-closed option: nothing corrects itself, nothing a machine reads as `unknown` changes anything, and every staff
action is audited.

## Decisions

### The chain is the truth (D1, D2, D27)

- For each wallet and asset, `holder:{provider}:{account}:{asset}` is compared with that address's USDC balance read
  through `ChainObserver.tokenBalances`, pinned at block `head − REQUIRED_CONFIRMATIONS[chain]`. A failed head read
  makes the whole wallet check unread; it never falls back to "latest".
- The wallet provider's balance is read only for a wallet that already has an unexplained variance, and only as a
  second witness in the case evidence. Spec §15.3 overrides §7.5 here, and the provider's rate limit (about 5
  requests a second) cannot carry 1,300 wallets every 15 minutes.
- Seven checks per run: wallet variance (`wallet_shortfall`, `wallet_surplus`), the fee wallet (`settle:fee_wallet`
  against `OFFRAMP_FEE_RECIPIENT` on chain, `fee_wallet`), negative user balances, `user:reserved` against open
  reservations (`reserve_mismatch`), terminal payouts against the provider (`payout_mismatch`), payouts and sends
  older than `reconStuckSeconds` (`stuck_payout`, `stuck_transfer`), and held unsupported-asset deposits.
- **Only the provider's `PAYOUT_NOT_FOUND` is a verdict about a payout.** Any other refusal or `unknown` leaves the
  payout unchecked for the next run (an auth outage must not burn the backlog or open cases).
- `tokenBalances` answers per address. An address it cannot read is missing from the answer, never reported as 0.
- Spec §7.5's "missed webhooks: `/webhook/history`" is not built (D27): webhooks are hints, credits come from the
  chain, so a missed webhook costs time, not money. Collections reconciliation waits for Phase 7.

### In-flight netting, zero tolerance, two runs (D3, D4, P10)

- A variance is explained when `0 ≤ ledger − chain ≤ inFlightMax`: for each payout from `funding` onward, and each
  send once `sent`, whose holder entry is not posted yet, its amount plus a fee allowance (`transfers.buffer_usd`, or
  `reconPayoutFeeAllowanceUsd` for a payout). In-flight items never explain a surplus.
- No tolerance: on-chain amounts are exact micro-dollars. A wallet or fee-wallet case opens only when **two
  consecutive runs that read that subject** saw a variance in the same direction. A run that could not read the
  subject neither advances nor resets its streak. The other kinds open on first sight.
- Severity: `critical` for a shortfall of $1.00 or more, a negative balance, a reserve mismatch or a payout mismatch;
  `info` below `reconInfoBelowUsd` ($1.00); `warn` otherwise. The design's "Tolerance $50.00" is a display band only.

### Runs and their persistence (D5, P1, P7)

- The worker's `recon` loop ticks every 30 s. It starts any `requested` run, and a scheduled run at :00, :15, :30 and
  :45 Lagos time. "Run now" enqueues `recon.run`, whose outbox handler only inserts a `requested` row (the 30 s
  handler timeout cannot hold a 10-minute run).
- One run at a time (unique partial indexes on running and requested runs); "Run now" during one answers
  `RECON_RUNNING` with the run's id. A run has a 10-minute deadline. A `running` run past its deadline plus 5 minutes
  is marked `failed` with `error_code 'abandoned'` by the next start, which then proceeds.
- A run with any unread wallet ends `partial`. `partial` affects only the run status and the degraded alert: two
  failed or partial runs in a row (not counting `stopped` ones) raise `recon.run_degraded`.
- Runs store `ledger_total` and `chain_total`, which the Overview shows as "Money held, ledger against chain".

### Nothing corrects money by itself (D6, D7, P8)

- There is no auto-fix: the design's auto-fix preview, its "Auto-fixed" column and the `reconciliation.autofix*`
  flags are not built (spec §7.5: "reconciliation never auto-credits"; the spec outranks the design).
- Case lifecycle: `open` → `escalated` (optional) → `resolved`. Only a person resolves a case, with a reason. One
  unresolved case per `(kind, subject_key)`. Every step appends to `recon_case_events`, the evidence trail.
- A re-checked kind whose variance goes away gets `cleared_at` ("Cleared on its own at {time}") but stays open until
  a person resolves it; if it returns, `cleared_at` is reset. Check-once kinds (`payout_mismatch`) never clear.
- **An `unknown` never opens, closes or resolves a case and never posts.**

### Adjustments: templates, two people, a journal guard (D8, D9, D10, D11, P2, P16, rulings 10 and 18)

- An adjustment is a journal entry of kind `adjustment`, built only from a template: `credit_user`, `debit_user`,
  `holder_loss`, `holder_surplus`, `suspense_to_user`, `fee_wallet_sweep`, or `reverse` of an approved adjustment.
  Never `user:reserved`. Idempotency key `adjustment:{id}`. New accounts: `settle:suspense` (credit-normal),
  `settle:losses` (debit-normal) and `external:fee_sweeps`.
- **Maker and checker.** One admin proposes; a different admin approves or rejects. The database enforces it:
  `CHECK (status NOT IN ('approved','rejected') OR decided_by <> proposed_by)` (so the maker may cancel their own
  proposal and expiry passes), and a trigger refuses any `adjustment` journal entry with no approved `adjustments`
  row behind it. Status moves only out of `proposed`; `setEntry` records the posted entry once. Approve, post and
  `setEntry` happen in one transaction, under the case row's lock.
- An adjustment of **$100.00 or more** needs an **Owner** as checker (config `adjustmentOwnerAboveUsd`, Owner-only to
  change). A proposal 7 days old or more is cancelled as expired by the next decision on it, recorded as `system`.
- Anything that debits `user:{id}:available` (`debit_user`, the reversal of `credit_user` or `suspense_to_user`) is
  refused `ADJUSTMENT_INSUFFICIENT` below zero: there is no debt model. Users are not told about corrections (D10).
- One live adjustment per case; no reversal of a reversal, no double reversal, no reversal of an unposted original.
- **Suspense is accounted per case** (ruling, Task 18 round 4). `holder_surplus` and `suspense_to_user` must be
  linked to a `wallet_surplus` case; a reversal inherits its original's case. The money a case holds in suspense is
  the sum of the `settle:suspense` postings of its approved adjustments. Approving any adjustment linked to a
  `wallet_surplus` case resolves it only when that sum is 0 afterwards; a move larger than the case holds, or a
  reversal of a `holder_surplus` larger than it holds, is refused. A resolved case is never reopened: any adjustment
  that would change what a resolved case holds is refused. So a move to the wrong user after its case resolved is
  corrected with `debit_user` plus `credit_user`, not a reversal. Before this rule, suspense was derived per wallet,
  and each of the holes found in review came from that.

### A separate admin service and database role (D12, D13, P4, P5)

- `admin-api` is built from the api image with its own entry point (`dist/admin/main.js`), port 4001, env file
  (`env/{env}.admin.env`, never the api's) and `mem_limit: 192m`. The customer api never holds the admin's database
  credentials, and admin-api refuses `DATABASE_APP_URL`.
- Database role `settle_admin` (NOLOGIN, a member of `settle_app`) adds `INSERT` on `config_versions` and on the
  admin, recon and adjustment tables, plus what each admin write needs. `settle_admin_login` logs in, used by
  admin-api alone. `settle_privileged(rel)` is true for the table owner or a member of `settle_admin`, and the
  owner-only guards of 0027 and 0034 switch to it. The migrator creates the login from `DATABASE_ADMIN_PASSWORD`,
  which must differ from the app password.
- The console is `apps/web` under `/admin/*`, served only on the admin host (one Next build on the one box). Caddy's
  main hosts answer 404 for `/admin*` and `/api/admin/*` inside `handle` blocks before anything else; the admin hosts
  send `/api/admin/*` to admin-api (prefix stripped), `/admin*` and `/_next/*` to web, and everything else to
  `/admin`. The order is checked with `caddy adapt` in `caddy:2.10.2`.

### Passkeys only, and strict sessions (D14, D15, D29, rulings 12 and 17)

- WebAuthn with `userVerification: "required"`, discoverable credentials, attestation `none`, through
  `@simplewebauthn/server` in `packages/adapter-webauthn` only. No password and no email-code fallback. The rpID is
  the admin host (`ADMIN_RP_ID`), so moving host invalidates every passkey. A sign counter that goes backwards
  refuses the sign-in and raises `admin.passkey_counter_regressed`.
- Cookie `__Host-settle_admin` (HttpOnly, Secure, SameSite=Strict), an opaque token stored as sha256, 12 h from
  sign-in and 30 minutes idle. Every mutating request needs `x-settle-admin: 1` and `Origin` equal to `ADMIN_ORIGIN`.
  Every write except a note and an escalation needs a passkey assertion from the last 5 minutes (sudo).
- Bootstrap: `pnpm ops:admin:invite` over the owner connection prints a one-time join link (48 h). After that,
  invites go out by email from admin-api directly (never the outbox; only the token's sha256 is stored). The link is
  `/admin/join#t=<token>`: the token rides in the fragment, which a browser never sends, so no access log keeps it.
- Re-inviting an **active** admin is refused (a link would let its holder add a passkey to that account). Disabling
  an admin revokes their sessions and passkeys. There is deliberately no break-glass reset: a lost last Owner is
  recovered by inviting a new email as Owner from the CLI, who then disables the old account.

### Roles, one audit log, masking (D16, D17, D18, P13, P17)

- Four roles (Owner, Operations, Support, Read-only) and 19 permissions in `ADMIN_PERMISSIONS`; the api enforces
  them, the web only hides what a role cannot use.
- **One audit log.** `ops_audit` gains nullable `admin_id`, `category`, `target`, `before`, `after`, `request_id` and
  `auth`; CLI rows keep working. Every admin write inserts its row in the same transaction as the change, written by
  the application use case (never also by route middleware). A reveal is audited before the value leaves. Every
  reason passes `checkNote`. The audit `request_id` is a server-made id per admin request, deliberately separate from
  the access log's request id (which a client may supply).
- Contacts are masked; bank accounts show the last four digits; BVN and NIN never appear in the console. A reveal
  (email, phone or bank account number) needs `pii.reveal`, sudo and a reason, and is capped at 20 per admin an hour.

### Config and flags from the console (D19, D20, P9, P11, Task 16 rulings)

- Editable keys come from `CONFIG_EDITABLE`, each with its bounds and the permission it needs; keys that gate
  approvals (`adjustmentOwnerAboveUsd`, `adjustmentMaxUsd`) are Owner-only. The console and `pnpm config:set` share
  `setConfig`. A change is effective now or at a time from 60 s in the past to 90 days ahead, names the version it
  was made from (`CONFLICT` if it moved), and one change kind at a time is serialised by an advisory lock.
- **The schedule-pending rule.** `ConfigRepo.effective` picks the highest version in effect, so a later "now" change
  would silently override a scheduled one. A kind with a pending scheduled version therefore refuses any new change
  (`CONFIG_SCHEDULE_PENDING`): each kind has at most one pending scheduled change. A change to one kind is refused
  when it would break the other kind's current or scheduled value (limits against risk settings).
- **Kill switches are exempt.** `payoutsPaused` and `sendsPaused` are set only through the kill route: reason and
  sudo, no typed CONFIRM, effective now, and the pending scheduled `feature_flags` version is cancelled in the same
  write, recorded in its audit row and reported ("A scheduled flag change was cancelled; set it again").
- **Flags are global only.** Per-user and percentage targeting is not built.

### Alerting (D25, P12)

- `ErrorReporter.message(event, context)` sends a Sentry message with `fingerprint: [event]` and tag `alert: true`.
  `alertingLogger` forwards every error-level event in `ALERT_EVENTS` that carries no `err`. Events already captured
  as exceptions (the six with a `reporter.capture` beside them, and `outbox.on_dead`) are not in the list, so
  nothing is reported twice.
- The Sentry alert rule (an issue tagged `alert:true` emails the founder) is set by hand; the build has no Sentry
  access (runbook: `admin.md`).

## Accepted readings of the spec

- **§6 "need two approvers"** is read as a maker plus one different checker (D8): the proposer counts as the first
  person, and the database refuses a decision by the proposer. Adding a third person would be a new status, not a
  change to the guard.
- **§10's per-user and percentage flag targeting is deferred** (D20). No current flag needs it, and building it would
  change flag resolution inside every money flow. It waits for the first flag that needs it.

## Consequences

- Every cent of drift waits for two people, and a correction no template covers needs a code change.
- A real loss smaller than the in-flight total stays hidden until those items settle; a case opens 15 to 30 minutes
  after the variance appears.
- Compromising admin-api gives an attacker an unfreeze and config writes; passkeys, sudo, the Origin check and the
  audit log stand in the way.
- Losing every Owner passkey costs one CLI run on the server and a new Owner email.
- A `failed` payout that never reached the provider opens no `payout_mismatch`: one refused at initiate is not
  checked, and one given up before the call matches "not found" (reconciliation runbook section 5).
