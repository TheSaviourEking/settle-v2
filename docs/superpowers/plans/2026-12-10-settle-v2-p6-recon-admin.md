# Settle V2 Phase 6: Reconciliation and Admin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Where this file lives.** `docs/superpowers/plans/2026-12-10-settle-v2-p6-recon-admin.md`, on branch `p6-recon-admin`, cut from `staging` at `4135a92` (Phases 1–5 merged). Checked against that code on 2026-12-10; see the note at the end.

> **Execution order: 1–9, 11, 10, 12–20** (Task 10 needs Task 11's tables: `admins`, `AdminRepo` and the wider `ops_audit` columns). Task and migration numbers are unchanged (`0036` is Task 8, `0037` is Task 11). Pre-flight rulings P1–P21 (2026-12-10) are applied in each task's own text.

**Goal:**
- Every 15 minutes, and on demand, the worker checks the ledger against the chain and the payout provider. Each difference it cannot explain opens a reconciliation case with its evidence. Nothing ever corrects money by itself.
- A correction is an `adjustment` journal entry. One admin proposes it, and a different admin approves it.
- Staff sign in to the admin console with passkeys. The console has users, money movements, reconciliation, compliance cases, fees and limits, flags, the audit log, team and roles, and passkeys.
- Every action in the console is audited, and personal data is masked until someone reveals it, which is also audited.

**Architecture:** The same modular monolith: ports and adapters, the double-entry ledger and the Postgres outbox.
- **New in the worker:**
  - the `recon` loop, at each quarter hour Lagos time;
  - the `recon.run` outbox topic, for runs started from the console;
  - the `monitors` loop, which raises the `bvn_not_found` spike alert.
- **New service:** `admin-api`. It is built from the same `apps/api` image, with its own entry point (`dist/admin/main.js`), its own port (4001), its own Postgres login (`settle_admin_login`) and its own session table. Caddy serves it only on the admin host. The customer api never holds the admin's database credentials.
- **New application modules:**
  - `packages/application/src/recon/` (runs, cases, adjustments);
  - `packages/application/src/admin/` (passkey sign-in, invites, sessions, sudo, permissions, console reads and writes);
  - `packages/application/src/recovery/unfreeze.ts` (the unfreeze and confirm-contacts code, taken out of the ops CLI so the console and the CLI share it).
- **Port changes:**
  - new port `PasskeyVerifier`, with its adapter in `packages/adapter-webauthn`;
  - `ChainObserver` gains `tokenBalances`;
  - `ErrorReporter` gains `message`.
- **Console UI:** `apps/web` under `/admin/*`, served only on the admin host.

**Tech Stack:** As Phase 5. Two new dependencies, both pinned exactly at install:
- `@simplewebauthn/server`, in `packages/adapter-webauthn` only;
- `@simplewebauthn/browser`, in `apps/web` only.

Both are WebAuthn ceremony code. We do not write WebAuthn parsing ourselves.

**Spec:** [docs/superpowers/specs/2026-11-16-settle-v2-build-design.md](../specs/2026-11-16-settle-v2-build-design.md): §6 (adjustments need two approvers), §7.5 (reconciliation), §8 (dead letters and kill switches in admin), §9 (admin identity, passkeys, roles, audit, PII), §10 (config set from admin), §15.3 and §15.8 (on-chain truth, fee wallet), §16 (pending answers). Also read:
- [roadmap row 6](2026-11-16-settle-v2-roadmap.md) and the rules under its table
- [docs/v2/design/settle-admin.html](../../v2/design/settle-admin.html): every view (`#overview`, `#users`, `#ledger`, `#recon`, `#fees`, `#flags`, `#audit`, `#team`, `#states`)
- [docs/v2/design/LOCKED.md](../../v2/design/LOCKED.md): copy rules
- ADRs 0002 (ledger), 0005 (sessions), 0007 (config), 0009 (field encryption), 0013 (identity checks and recovery)
- `docs/runbooks/compliance.md` §§5–6 (unfreeze with the chain check and the hand-written SQL repair, held recoveries); §4 is the BVN requirement

## Decisions made for this phase (controller calls; the founder can overturn them)

One line each: the decision, why, and the cost if it is wrong. "FOUNDER:" marks a call that needs the founder; the default given here is what gets built.

| # | Decision | Why | Cost if wrong |
|---|---|---|---|
| D1 | **The chain is the truth.** For each wallet and asset, `holder:{provider}:{account}:{asset}` is compared with that address's USDC balance read through `ChainObserver.tokenBalances`. The read is pinned at block `head − REQUIRED_CONFIRMATIONS[chain]`. `WalletProvider.balances` is called only for a wallet that already has an unexplained variance, and only as a second witness in the case evidence. | §15.3 overrides §7.5, which compares against the provider's balance. The provider allows about 5 requests a second, so asking it about 1,300 wallets every 15 minutes is too much load. | We would not see a disagreement between the provider and the chain on a wallet whose ledger matches the chain. |
| D2 | **Seven checks per run:**<br>1. wallet variance (`wallet_shortfall` / `wallet_surplus`)<br>2. the fee wallet (`settle:fee_wallet` against `OFFRAMP_FEE_RECIPIENT` on chain, `fee_wallet`)<br>3. negative user balances (`negative_balance`)<br>4. `user:reserved` against the sum of open reservations (`reserve_mismatch`)<br>5. payout state against provider status (`payout_mismatch`): each payout is checked once, at least 10 minutes after it turns terminal<br>6. non-terminal payouts and transfers older than `reconStuckSeconds` (`stuck_payout`, `stuck_transfer`)<br>7. held unsupported-asset deposits (`unsupported_asset`) | These are §7.5 and §15.8, plus the invariants the ledger relies on. | Each check is one function, so adding one is a small task. |
| D3 | **In-flight netting.** A variance is explained when `0 ≤ ledger − chain ≤ inFlightMax`. `inFlightMax` adds up, for each of the wallet's payouts and transfers whose money may have left and whose holder entry is not yet posted, its amount plus a fee allowance (the send's reserved buffer, `transfers.buffer_usd`, or `reconPayoutFeeAllowanceUsd` for a payout). In-flight items never explain a surplus. | An `unknown` outcome is a range, not a number. | A real loss smaller than the in-flight total stays hidden until those items settle. The next run after that sees it. |
| D4 | **Zero tolerance, two runs.** A variance opens a case only when two consecutive runs that **read** that subject (completed or partial) saw it in the same direction. A run that could not read the subject (unchecked) neither advances nor resets its streak. This holds for wallets and the fee wallet; the other kinds open on first sight. `partial` affects only the run status and `recon.run_degraded` (D5), never case opening.<br>Severity:<br>• `critical`: a shortfall of at least $1.00, a negative balance, a reserve mismatch or a payout mismatch<br>• `info`: anything below `reconInfoBelowUsd` ($1.00)<br>• `warn`: everything else<br>The design's "Tolerance $50.00" is only a display band on the Overview. | On-chain micro-USD amounts are exact, so a tolerance would only hide money. What two runs absorb is the gap between a deposit confirming on chain and the ledger crediting it. | A case opens 15 to 30 minutes later than it could. |
| D5 | **Schedule.** The `recon` loop ticks every 30 s. On each tick it starts any `requested` run, and it starts a scheduled run at :00, :15, :30 and :45 Lagos time. "Run now" (Operations and up) enqueues `recon.run`, whose outbox handler only inserts a `requested` run row and returns (the 30 s handler timeout cannot hold a 10-minute run).<br>• Only one run at a time: a unique partial index covers running runs (and one more covers requested runs), and "Run now" while one is requested or running answers `RECON_RUNNING`.<br>• A run has a 10-minute deadline. A `running` run past its deadline plus 5 minutes is marked `failed` (`error_code 'abandoned'`) by the next start, which then proceeds.<br>• A wallet whose read is `unknown` is recorded as unchecked and is never compared as zero. A run with any unchecked wallet ends `partial`; that affects only the run status and the degraded alert (D4).<br>• Two failed or partial runs in a row raise `recon.run_degraded`. | The design shows quarter-hour runs and "Run now". | "Run now" starts up to 30 s late. |
| D6 | **Nothing corrects money by itself.** The design's auto-fix preview, the "Auto-fixed" column and the `reconciliation.autofix*` flags are not built. A fix is a proposed adjustment (D8). | Spec §7.5: "reconciliation never auto-credits." The spec outranks the design. | Every cent of drift waits for two people. |
| D7 | **Case lifecycle:** `open` → `escalated` (optional) → `resolved`.<br>• Only a person resolves a case, and must give a reason. An approved adjustment linked to the case resolves it in the same transaction.<br>• If a later run reads the subject and finds the variance has gone, the case gets `cleared_at` and shows "Cleared on its own at {time}", but it stays open until a person resolves it. If the variance comes back, `cleared_at` is reset to null. Only kinds re-checked every run can clear: check-once kinds (`payout_mismatch`) never get `cleared_at`.<br>• There is one unresolved case per `(kind, subject_key)`.<br>• Every step appends a row to `recon_case_events`, which is the evidence trail, including an adjustment's propose, post, reject and cancel. | Nothing that once looked wrong may disappear without a person seeing it. | One extra click on cases that cleared themselves. |
| D8 | **Adjustments come from templates only.**<br>• Templates: `credit_user`, `debit_user`, `holder_loss`, `holder_surplus`, `suspense_to_user`, `fee_wallet_sweep`, and `reverse` of an approved adjustment.<br>• Never `user:reserved`.<br>• Idempotency key `adjustment:{id}`.<br>• The maker proposes; a different admin approves.<br>• The database enforces it: `CHECK (status NOT IN ('approved','rejected') OR decided_by <> proposed_by)` (so the maker may cancel their own proposal, and expiry passes), plus a trigger that refuses any `adjustment` journal entry with no approved `adjustments` row behind it.<br>• Status moves only out of `proposed` (`AdjustmentRepo.decide`); the posted entry's id is recorded afterwards by `AdjustmentRepo.setEntry`, once, on an approved row.<br>• Every template or reversal that debits `user:{id}:available` (`debit_user`, and the reverse of `credit_user` or `suspense_to_user`) is refused `ADJUSTMENT_INSUFFICIENT` when it would take the balance below zero (D10). | With free-form postings, a typo becomes a money movement. Spec §6: "need two approvers". | A correction no template covers needs a code change. |
| D9 | **FOUNDER:** an adjustment of **$100.00 or more** needs an **Owner** as the checker. Below that, an Owner or Operations may check. This is the config value `adjustmentOwnerAboveUsd`, default `"100.00"`. | The design says "Variance above $100 needs an Owner". | It is config, so the founder changes it in the console. |
| D10 | **FOUNDER:** users are not told about corrections. An adjustment sends no notice and adds no activity row. Any adjustment that debits `user:available` (`debit_user`, or a reversal of `credit_user` or `suspense_to_user`) is refused (`ADJUSTMENT_INSUFFICIENT`) if it would take it below zero, because there is no debt model. | The design says "The user is not notified." Clawback policy is the founder's call. | The founder asks for a notice template later. |
| D11 | **New ledger accounts:**<br>• `settle:suspense` (kind `settle_suspense`, credit-normal): unexplained money on chain until it is attributed<br>• `settle:losses` (kind `settle_losses`, debit-normal): a shortfall that Settle covers<br>• `external:fee_sweeps` (kind `external`): money moved out of the fee wallet | Every template needs a named counterpart. Holding money in suspense is better than guessing whose it is. | Renaming means a migration. |
| D12 | **Admin is a separate service and database role.**<br>• `settle_admin` (NOLOGIN) is a member of `settle_app`. It also gets `INSERT` on `config_versions` and on the admin, recon and adjustment tables.<br>• `settle_admin_login` logs in and is used by `admin-api` alone.<br>• A new function, `settle_privileged(rel oid)`, returns true for the table owner or a member of `settle_admin`. The three owner-only guards from 0027 and 0034 switch to it. | The console must change config and clear freezes (spec §2, §9). Without this, a compromised customer api could do those things too. | Compromising `admin-api` gives the attacker an unfreeze. Passkeys and audit are what stand in the way. |
| D13 | **The console is `apps/web` under `/admin/*`, on the admin host only.**<br>• Caddy on the main host answers 404 for `/admin*` and `/api/admin/*`.<br>• Caddy on the admin host redirects every other page path to `/admin` and proxies `/api/admin/*` to `admin-api:4001`.<br>• In development, a Next rewrite sends `/api/admin/v1/*` to `ADMIN_API_ORIGIN`. | It keeps one Next build on the $8 box (hosting budget). | A Caddy mistake would expose the console's pages. They hold no data without an `admin-api` session. |
| D14 | **Passkeys only** (WebAuthn): `userVerification: "required"`, discoverable credentials, attestation `none`.<br>• The design's "authenticator" means a passkey on the device, not TOTP.<br>• No password, and no email-code fallback.<br>• A lost passkey: another passkey of the same admin, or an Owner re-invites them.<br>• If the last Owner is lost: `pnpm ops:admin:invite <email> --name <name> --role owner --note <text> --yes` over the owner connection.<br>• A sign counter that moves backwards (a cloned key) refuses the sign-in and raises `admin.passkey_counter_regressed`. | Spec §9: "passkeys required". | Losing every Owner passkey costs one CLI run on the server. |
| D15 | **Admin sessions.**<br>• Cookie `__Host-settle_admin`: HttpOnly, Secure, SameSite=Strict, no Domain.<br>• An opaque 32-byte token, stored as sha256 in `admin_sessions`.<br>• Lasts 12 h from sign-in and ends after 30 minutes idle.<br>• Every mutating request needs `x-settle-admin: 1` and `Origin` equal to `ADMIN_ORIGIN`.<br>• **Sudo:** every write except adding a note and escalating needs a passkey assertion from the last 5 minutes (`ADMIN_SUDO_REQUIRED`). | This follows the customer session model (ADR 0005), made stricter for staff. | Staff tap their key more often. |
| D16 | **Roles:** Owner, Operations, Support and Read-only, with the design's 13-row permission matrix copied exactly into `contracts/src/admin.ts` (`ADMIN_PERMISSIONS`). Six rows the design lacks are added (19 keys in all):<br>• `adjustments.approve`: Owner, Operations (the design's single "Post ledger adjustments" row becomes `adjustments.propose`)<br>• `pii.reveal`: Owner, Operations, Support<br>• `cases.decide`: Owner, Operations<br>• `users.unfreeze`: Owner, Operations<br>• `contacts.confirm`: Owner<br>• `passkeys.own`: everyone<br>The api enforces permissions; the web only hides what a role cannot use. | This is the design. Founder-only CLI actions map to Owner (D23). | A row changes in one table. |
| D17 | **One audit log.** `ops_audit` gains nullable columns: `admin_id`, `category`, `target`, `before`, `after`, `request_id`, `auth`.<br>• CLI rows keep working unchanged.<br>• Every admin write inserts its row in the same transaction as the change. The application use case writes it; route middleware (`auditOf`) only builds the actor and extras, so no action is audited twice.<br>• A reveal is audited before the value leaves the server.<br>• Every reason must pass `checkNote` (the CLI's `noteOf`, moved to application): no ID, account or phone number, no date, no email. | The design: "Every admin action, with who, what changed and why." The log must not itself become a store of personal data. | Staff have to name things by id. |
| D18 | **Masking.**<br>• Contacts go through `maskContact`. Bank accounts show `···last4`.<br>• **BVN and NIN never appear in the console at all,** only "verified".<br>• A reveal covers an email, a phone or a bank account number. It needs `pii.reveal`, sudo and a reason, and is capped at 20 per admin per hour. | Spec §9: personal-data minimisation. | Support asks an Operations admin to look at an ID record through the CLI. |
| D19 | **Fees and limits.**<br>• NG only: corridor tabs wait for a second country.<br>• The editable keys come from the registry `CONFIG_EDITABLE`, with label, help, unit, bounds and the permission each needs. `adjustmentOwnerAboveUsd` and `adjustmentMaxUsd` (they gate approvals, D9) need `team.manage`, so only an Owner changes them.<br>• A change writes a new version, effective now or at a set time (60 s in the past up to 90 days ahead), and names the `baseVersion` it was made from (`CONFLICT` if the effective version has moved).<br>• "Cancel scheduled change" writes a new version holding the value in effect now.<br>• **A kind with a pending scheduled version refuses any new change** (`CONFIG_SCHEDULE_PENDING`). `ConfigRepo.effective` picks the highest version, so a later "now" change would silently override the scheduled one. **The kill switches are exempt** (D20): setting one writes now and cancels the pending `feature_flags` version, and says so.<br>• Both the console and `pnpm config:set` go through the shared `setConfig`. | ADR 0007; versions are never edited. | Someone has to cancel a scheduled change before making an urgent one. |
| D20 | **Flags are global only.**<br>• The console lists every `featureFlagsShape` key with On/Off and its history.<br>• `payoutsPaused` and `sendsPaused` are kill switches: they need a reason and sudo, but no typed CONFIRM. They are exempt from `CONFIG_SCHEDULE_PENDING`: setting one writes a version effective now, which supersedes (cancels) any pending scheduled `feature_flags` version. The cancellation is recorded in the same audit row and returned, and the console says "A scheduled flag change was cancelled; set it again."<br>• Per-user and percentage targeting (the design's "Rules" section) is **not built**: no current flag needs it, and adding it would change flag resolution in every money flow. | YAGNI. Spec §10's targeting waits for a flag that needs it. | The design's rules UI waits. |
| D21 | **Users.**<br>• The design's Suspend/Reinstate is our freeze/unfreeze. The buttons read "Freeze"/"Unfreeze" and the status reads "Frozen".<br>• The copy is corrected to the Phase 5 rules: a frozen person can still sign in, see their balance and get paid.<br>• Unfreeze runs the Phase 5 chain check. If it refuses, the path is the Owner's "Confirm contacts".<br>• The waitlist and country filters are dropped: there is no waitlist.<br>• "Unlock code lockout" clears the user's `code:contact:*` and `stepup:user:*` rate events.<br>• "Resend wallet provisioning" appears only while `walletStatus ≠ ready`.<br>• Sessions show the device and when each started, with no location: we keep no IP history. | Phase 5 D9 and D20 are the rules. | Copy differs from the design by a few words. |
| D22 | **A compliance cases screen** (missing from the design, drawn in Task 1) maps the ops CLI:<br>• `case:close`, `kyc:decide`, `unfreeze` and `recovery:release`: Operations and up<br>• confirm contacts: Owner<br>• `id:release` and `recovery:reset-bank` stay in the CLI only: they are rare and need typed numbers.<br>`recovery:held` becomes a masked, audited read. | Phase 5 D14: "Phase 6 replaces the CLI with console screens." | — |
| D23 | **Confirm contacts** (carried item). The founder has called the owner and is satisfied. They choose either the old-contacts snapshot of one change in the chain, or the current contacts. In one transaction, under the user-row lock:<br>• restore that snapshot<br>• revoke every session<br>• mark the chain's live changes undone<br>• end the held recoveries<br>• clear the freeze and close the `not_me` cases<br>• audit `contacts:confirm` and `unfreeze`<br>No contact value is ever typed: a snapshot is chosen by change id. It exists as the CLI command `pnpm ops:confirm-contacts`, founder-only by runbook, and as the console action, which is Owner-only. | Today this path is hand-written SQL, and it must exist before the first real escalation. | In the CLI, "founder-only" is a runbook rule, not something the code enforces. |
| D24 | **`lockUser` becomes `FOR NO KEY UPDATE`.** It still conflicts with sign-in's `FOR SHARE`, so a contact change still waits for a sign-in in flight. It no longer blocks the `FOR KEY SHARE` a foreign-key check takes. It also removes the upgrade that `completeRecovery` and `notMe` make inside one transaction, from `lockCashoutProfile`'s NO KEY UPDATE to FOR UPDATE. That upgrade is the same deadlock shape that commit b2e3bf3 fixed. | Postgres lock conflict table: FOR SHARE conflicts with FOR NO KEY UPDATE, and FOR KEY SHARE does not. | None known. Two regression tests pin both properties. |
| D25 | **Ops alerting.** `ErrorReporter.message(event, context)` sends to Sentry `captureMessage` with `fingerprint: [event]`. `alertingLogger` forwards every error-level event in `ALERT_EVENTS` to it. **No double reporting:** events already sent through `reporter.capture` (`payout.needs_review`, `transfer.needs_review`, `transfer.fee_absorbed`, `deposit.needs_review`, `sanctions.list_refused`, `recovery.notice_token_mismatch`) and `outbox.on_dead` (logged with `err`, which `createLogger` captures) are not in `ALERT_EVENTS`, and `alertingLogger` skips `message` for any call that carries `err`.<br>**`bvn_not_found` spike:** at least 5 BVN `not_found` results in the last hour, making up at least 50% of the answered BVN confirmations in that hour, raises `kyc.bvn_not_found_spike` (at most once an hour).<br>**FOUNDER:** the Sentry alert rule and the email it goes to. Default: one rule, "any new issue tagged alert → founder's email". The code only forwards events; the founder sets the rule by hand, following the Task 20 runbook (no Sentry access from the build). | Today only exceptions reach Sentry: the six alert lines that sit next to a `reporter.capture` and `outbox.on_dead` already do; the other error-level alert lines added in Phases 3–5 reach nobody. | A noisy event can be removed from `ALERT_EVENTS`. |
| D26 | **Finding m6.** A read that decrypts contact changes audits `unfreeze:read-contacts` whenever any change was opened, not only when the chain is non-empty. | Every read of personal data is audited (Phase 5 D14). | — |
| D27 | **Spec §7.5's "missed webhooks: `/webhook/history`" is not built.**<br>• Webhooks are only hints, and credits come from the chain (§15.3), so a missed webhook costs time, not money.<br>• Collections reconciliation waits for Phase 7, which builds collections. | — | One more check later, if OnSwitch starts carrying money facts in webhooks. |
| D28 | **FOUNDER: admin hosts** (controller ruling 2026-12-10).<br>• `admin.settleme.cash` for production and `v2-staging-admin.settleme.cash` for staging (V2 staging itself is `v2-staging.settleme.cash`, because V1's staging plan claims `staging.settleme.cash`; a single-level name keeps it inside one DNS label pattern).<br>• They need DNS A records to the server.<br>• Until January, V2 staging runs on the Dallas V1 box behind V1's Caddy: the `v2-staging-admin.settleme.cash` block is added by hand to V1's server Caddyfile (Task 20 runbook). `deploy/Caddyfile`'s staging admin block goes live with V2's own Caddy.<br>• The WebAuthn rpID is the host. Moving host invalidates every passkey (re-invite). Staging passkeys are bound to `v2-staging-admin.settleme.cash`; the January move keeps the name, so they survive. | Outside account (DNS). | A re-invite for each admin (staging admins if the staging name changes again). |
| D29 | **Bootstrap.** `pnpm ops:admin:invite <email> --name <name> --role owner\|operations\|support\|read_only --note <text> --yes` runs over the owner connection and prints a one-time join link that lasts 48 hours. This is how the first Owner gets in. After that, invites come from the console and go out by email (`admin_invite`), sent by `admin-api` directly through the email port after commit, never through the outbox; only the token's sha256 is stored. If the send is rejected or unknown, the console shows the inviter the one-time join link, once. | The first admin has no one to invite them. | — |

**Out of scope:**
- per-user and percentage flags (D20)
- collections reconciliation (D27)
- mobile admin
- admin notifications other than invites
- a customer-visible record of corrections (D10)
- spec §8's other kill switches (collections paused, per-provider disable): Phase 7, with collections
- a tolerance band for the fee wallet if the provider pays fees late or in batches (watch the first staging runs; Task 9 uses the two-run rule)

## Global Constraints

- **Dependency rule:** `contracts ← domain ← application ← {persistence, adapters/*} ← apps/*`, enforced by `pnpm depcruise`. Only composition roots import adapters, and `@simplewebauthn/server` appears only in `packages/adapter-webauthn`.
- **Provider names:** a provider name appears only in its adapter, env key names, its webhook route and the composition roots (`tools/providerNames.test.ts`). Console copy says "provider", as the design does.
- **Outcomes:**
  - Every port call returns `Outcome` and has a 10 s deadline. One documented exception: `PasskeyVerifier.registrationOptions`/`authenticationOptions` return plain promises (local crypto, never `unknown`); its `verify*` calls return `Outcome`.
  - `tokenBalances` answers per address. An address it cannot read is missing from `ok`, never reported as 0.
  - **An `unknown` never opens, closes or resolves a case and never posts.** It only marks something unchecked.
- **Money:**
  - micro-USD `bigint` everywhere, and amounts in JSON are decimal strings;
  - the ledger is append-only, and corrections are only `adjustment` entries built by `adjustmentEntry`;
  - no code path sets a balance.
- **Identity:**
  - Admin routes take the admin only from the `__Host-settle_admin` session (`requireAdmin`), never from a body.
  - Customer routes never see admin tables. The customer api process has no `settle_admin_login` credentials.
- **Every admin write:**
  - checks its permission (`can(role, perm)`);
  - checks sudo where D15 needs it;
  - requires a reason that passes `checkNote`, at most 500 characters ("Run now" included). The auth ceremonies (sign-in, sudo, join, adding a passkey) take no reason;
  - writes its `ops_audit` row in the same transaction, from the application use case (never also from route middleware);
  - requires `x-settle-admin: 1` and a matching `Origin`.
- **PII:**
  - masked by default, and reveals are audited (D18);
  - BVN and NIN are never returned by `admin-api`;
  - no contact, account number, ID number, passkey public key, token or challenge is ever logged.
- **Copy:**
  - follows LOCKED.md: plain, calm and short, no exclamation marks, no icons, Geist only, and colour only for failure;
  - every failure says what failed, what is shown instead, that nothing moved, and what happens next (design `#states`).
- **Migrations:** new ones start at `0035`. Applied migrations are never edited.
- **TDD:** a failing test comes before the code, in every task except Task 1 (design only). No test or tool calls a live provider.
- **Verification per task:** `pnpm turbo build typecheck lint test --concurrency=2 && pnpm depcruise`. The forced full run (`--force`) happens after Tasks 9, 16 and 20 (the Phase 5 controller ruling: per-task runs use turbo's cache because a forced run took about 1.5 h on the build Mac; forced runs only at checkpoints and before the PR).
- **Commits:** every message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A recon run while a cash-out is in flight.** The payout is `funded`, so the money has left the chain but the holder is not yet debited. Seen from the chain, the wallet is short by the payout amount. No case opens, because the in-flight netting explains it (D3).
   - Pinned by Task 9, test `a funded cash-out in flight opens no shortfall case`.
   - Also pinned by Task 7, `walletVariance` with `ledger 100, chain 40, inFlightMax 60 → none`.
2. **The chain read fails for some wallets.** `tokenBalances` answers `unknown`, or leaves addresses out. Those wallets are marked unchecked. No case opens, no case clears, and the run ends `partial`. Two in a row raise an alert.
   - Pinned by Task 9, tests `an unreadable wallet is unchecked, never zero` and `two partial runs in a row raise recon.run_degraded`.
3. **The same person tries to be both maker and checker.** They might use two browser sessions, or have their role changed between proposing and approving. The approval is refused with `ADJUSTMENT_SAME_ADMIN`, and the database refuses it too.
   - Pinned by Task 10, tests `the maker cannot approve from another session` and `an approver demoted to Support is refused`.
   - Pinned by Task 8, test `the database refuses an approval or rejection decided by the maker`.
4. **A scheduled limit change is pending, and someone applies a fee change "now".** Without a guard, the "now" version would silently override the scheduled one (D19). The change is refused with `CONFIG_SCHEDULE_PENDING`.
   - Pinned by Task 16, test `a change to a kind with a pending scheduled version is refused`.
5. **The last Owner demotes or disables themselves, or revokes their last passkey.** Refused with `ADMIN_LAST_OWNER` or `ADMIN_LAST_PASSKEY`, so the console never ends up with nobody able to run it.
   - Pinned by Task 12, tests `the last active owner cannot be demoted or disabled` and `an admin's last passkey cannot be revoked`.

---

### Task 1: Design the missing console screens

The console design (`settle-admin.html`) is the source for screens and copy. Some screens Phase 6 needs are not drawn, and some drawn ones contradict the spec or Phase 5. This task changes the prototype first (the "design missing screens first" rule), so the web tasks build from drawings.

**Files:**
- Modify: `docs/v2/design/settle-admin.html`

**Interfaces:**
- Produces the hash routes and copy that Tasks 17–19 build. The page and confirm copy, button labels and the empty and error states on these routes are final once this task is merged.

- [ ] **Step 1: Remove what the spec forbids or the code does not have.**
  - Remove auto-fix everywhere (D6):
    - the "Auto-fix preview" block and the "Apply fix" confirm;
    - the "Auto-fixed" column and the "Auto-fixed 1" run step;
    - the `reconciliation.autofix` and `reconciliation.autofix_max_usd` flags;
    - the audit rows "Ran auto-fix";
    - in `PERMS`, row 8 "Resolve discrepancies and run auto-fix" becomes "Resolve discrepancies" (same roles: Owner, Operations).
  - Reconciliation subtitle: "Every 15 minutes the ledger is checked against the chain: each wallet's balance, the fee wallet, reservations, payouts against the provider, and anything stuck. Nothing is corrected automatically."
  - Users (D21):
    - drop the waitlist tab and the country filter;
    - Suspend/Reinstate becomes "Freeze user"/"Unfreeze user", and the chip reads "Frozen";
    - Freeze confirm copy: "They can still sign in, see their balance and get paid. Nothing can leave their account until it is unfrozen."
  - Flags (D20): show only the real keys (`payoutsPaused`, `sendsPaused`, `withdrawalsEnabled`, `offrampFromAccount`, `tier2Enabled`, `tier3Enabled`, `recoveryEnabled`, `tier2RequiresBvn`), with no Rules section. `payoutsPaused` and `sendsPaused` are kill switches.
  - Fees and limits (D19):
    - drop the corridor tabs;
    - rows come from `CONFIG_EDITABLE` (Task 5): cash-out fee; minimum cash-out; for each tier, daily limit, per-transaction limit and daily receive review threshold; minimum send; quote lifetime;
    - a "Reconciliation settings" group with the five Phase 6 keys: below which a case is Info (`reconInfoBelowUsd`), when a payout or send counts as stuck (`reconStuckSeconds`), the payout fee allowance (`reconPayoutFeeAllowanceUsd`), the Owner-approval threshold (`adjustmentOwnerAboveUsd`) and the largest adjustment (`adjustmentMaxUsd`). The last two are Owner-only: for Operations they show read-only with the line "Only an Owner changes approval thresholds."
  - Team (D14): the subtitle becomes "Admins sign in with a passkey: a security key, or the one built into their phone or laptop. Money settings, meaning fees, limits, flags and kill switches, need Owner or Operations." The "Two-step sign-in" column becomes "Passkeys", showing a count and kinds.
    - The permission matrix (`PERMS`) gains the six D16 rows, in `ADMIN_PERMISSIONS` order (Task 5): "Approve ledger adjustments" (Owner, Operations) directly after "Post ledger adjustments" (which stays as the propose row); then, after "Invite admins and change roles", "Reveal personal data" (Owner, Operations, Support), "Decide compliance cases" (Owner, Operations), "Unfreeze users" (Owner, Operations), "Confirm contacts" (Owner) and "Manage your own passkeys" (everyone). 19 rows in all.
- [ ] **Step 2: Draw the screens that are missing,** in the same language: hairlines, no icons, confirm in place, review and type CONFIRM.
  - `#signin`:
    - Mark;
    - "Sign in to Settle Admin";
    - one button, "Sign in with your passkey";
    - the failure line "That passkey didn't work. Try again, or ask an Owner to send you a new invite.";
    - the expired-session line "You were signed out after 30 minutes without activity."
  - `#join`:
    - "{Name} invited you as {Role}";
    - "Create your passkey";
    - the expired line "This invite has expired. Ask an Owner for a new one."
  - `#passkeys` (the admin's own):
    - a table (Name, Kind "Security key" or "On this device", Added, Last used);
    - "Add a passkey";
    - Revoke, a confirm in place with a reason;
    - "You can't remove your last passkey."
  - **Sudo prompt:** an inline line above any confirm: "Confirm it's you" with a button "Use your passkey". It shows when the last check was more than 5 minutes ago.
  - `#recon/<id>` drawer:
    - the evidence (runs it was seen in, ledger, chain, in-flight, provider balance when read);
    - History with every event;
    - actions "Propose adjustment" (template select, amount, reason; the journal legs shown as a preview), "Resolve with note" and "Escalate".
    - A cleared case shows the line "Cleared on its own at {time}. Resolve it with a note once you know why."
  - **Adjustments** (`#ledger`, a section "Adjustments waiting for approval"):
    - the row shows maker, template, amount, legs and reason;
    - the drawer has Approve and Reject, each with a reason;
    - the maker sees "You proposed this. Another admin approves it.";
    - at $100.00 or more: "Needs an Owner to approve."
  - **Masked fields** on `#users/<u>`: each contact and bank row shows the masked value and a "Reveal" link. The reveal confirm reads "Reveal {field}? Your name, the reason and the time are saved to the audit log." Afterwards the value shows for 60 s, then masks again.
  - `#cases`: open compliance cases (kind, user, opened, subject).
    - `#cases/<id>` drawer per kind: Decide (approve/reject), Close, Unfreeze, the chain verdict lines, and Release a held recovery.
    - For an Owner: "Confirm contacts", which lists each snapshot masked with "Restore these contacts", plus "Keep current contacts". The confirm reads "This restores the contacts above, signs out every device, ends held recoveries and unfreezes the account."
  - `#team` invite result: sent shows "Invite sent to {email}. It lasts 48 hours."; not sent (the email was refused or its outcome is unknown) shows "The email didn't go out. Send them this link yourself; it works once and lasts 48 hours, and it won't be shown again." with the link and a Copy button.
  - `#flags` kill switch: when setting it cancelled a scheduled flag change, the confirm result reads "A scheduled flag change was cancelled; set it again."
  - Overview:
    - "Money held against provider wallets" becomes "Money held, ledger against chain", with the last run's time;
    - Provider health comes from worker loop status ("Payout tracking: up, last pass 12 s ago"). There are no latency sparklines.
    - "Needs attention" adds "Dead letters" (outbox) and "Adjustments waiting".
- [ ] **Step 3: Check.**
  - Every route renders in light and dark at 400 px with no horizontal scroll.
  - No alert, confirm or prompt.
  - No crypto words outside wallet addresses.
  - `grep -c "auto-fix\|autofix" docs/v2/design/settle-admin.html` prints `0`.
- [ ] **Step 4:** Commit `design(admin): passkeys, cases, adjustments and reveal; drop auto-fix`.

### Task 2: The contact-change lock no longer blocks foreign-key checks

**Files:**
- Modify:
  - `packages/persistence/src/repos/accountRepo.ts` (`lockUser`, and the comments on `lockUser`, `replaceContact` and `restoreContacts`)
  - `packages/ports/src/repos.ts` (the `replaceContact`/`restoreContacts`/`lockCashoutProfile` doc lines: "FOR NO KEY UPDATE")
  - `packages/persistence/src/repos/identityRepo.ts` (the comment near line 156 that says the contact change holds "(FOR UPDATE)")
- Test: `packages/persistence/src/repos/accountRepo.test.ts`

**Interfaces:**
- `lockUser(userId)` runs `SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE` (Drizzle `.for("no key update")`). Its signature is unchanged.

- [ ] **Step 1: Write failing tests** against the real database, each with two connections:
  - `a contact change still waits for a sign-in holding the user row FOR SHARE`. Tx A runs `findUserIdByContact` (FOR SHARE) and holds it. Tx B runs `replaceContact`. Assert that B has not finished after 300 ms, then that B finishes after A commits.
  - `a contact change does not block a foreign-key check on the user`. Tx A runs `replaceContact` and holds it. Tx B inserts a `step_up_codes` row for the same user (an FK KEY SHARE). Assert that B commits while A is still open.
  - `the recovery-completion lock order lets a foreign-key check through`. A deterministic interleaving: Tx A runs `lockCashoutProfile`, then `replaceContact` (the `completeRecovery`/`notMe` order, which takes `lockUser`), and holds both. Tx B then inserts a `step_up_codes` row for the same user (an FK KEY SHARE on `users`). Assert that B commits while A is still open, then commit A. (Before the fix, `lockUser`'s FOR UPDATE blocks B until A commits.) Every test in this task must fail before the fix; the earlier "cannot deadlock" barrier test is dropped because it could not.
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/persistence -- accountRepo`. Expected: the second and third tests FAIL (B does not finish while A is open).
- [ ] **Step 3:** Change `lockUser` to `.for("no key update")` and update the comments.
- [ ] **Step 4:** Run the full pipeline. Expected: pass, including Phase 5's `recovery` and `notMe` race tests.
- [ ] **Step 5:** Commit `fix(persistence): the contact-change lock is FOR NO KEY UPDATE, so it cannot deadlock a key check`.

### Task 3: Ops alerting, and the `bvn_not_found` spike

**Files:**
- Modify:
  - `packages/ports/src/system.ts` (`ErrorReporter.message`)
  - `packages/observability/src/sentry.ts` and `index.ts`
  - `packages/observability/src/fromEnv.ts`: `loggerFromEnv(service: "api" | "worker" | "admin", env)` wraps the logger it builds in `alertingLogger` with the same reporter (Task 13's admin-api uses `"admin"`)
  - `apps/api/src/compose.ts`, `apps/worker/src/compose.ts` (the worker builds a second Sentry reporter near line 291; reuse the logger's reporter so an alert is sent once)
  - `packages/persistence/src/repos/complianceRepo.ts` with `packages/ports/src/repos.ts` (`ComplianceRepo.bvnOutcomesSince`)
  - `apps/worker/src/worker.ts`, `apps/worker/src/health.ts` (`createHealthTracker`'s `last` literal gains `"monitors"`; Task 9 adds `"recon"`)
  - `apps/worker/src/types.ts` (`monitorsIntervalMs`, default `900_000`)
- Leave unchanged: the application sites that call `reporter.capture(new Error(...))` next to an alert log line (`payouts/applyTransition.ts:75`, `transfers/applyTransition.ts:81,85`, `transfers/resolve.ts:218`, `screening/sanctionsRefresh.ts:184`, `compliance/notices.ts:153`); their events are kept out of `ALERT_EVENTS` instead.
- Create:
  - `packages/observability/src/alerting.ts` (+ test)
  - `packages/application/src/compliance/bvnSpike.ts` (+ test)
  - `apps/worker/src/loops/monitors.ts` (+ test)

**Interfaces:**
- `ErrorReporter.message(event: string, context?: Record<string, unknown>): void`.
  - Sentry: `captureMessage(event, { level: "error", fingerprint: [event], tags: { alert: "true" }, extra: scrubbed })`.
  - `noopReporter.message` does nothing.
- `ALERT_EVENTS: ReadonlySet<string>`. It holds every existing error-level alert event **that does not already reach Sentry**:
  - `payout.fund_unrecorded`, `payout.late_watch`
  - `compliance.case_opened`, `notify.security_no_secret`
  - and Phase 6's `recon.case_opened` (critical only), `recon.case_escalated` (logged at error level only for a critical case, Task 15), `recon.run_degraded`, `kyc.bvn_not_found_spike` and `admin.passkey_counter_regressed`.
  - **Not listed (no double reporting):** `payout.needs_review`, `transfer.needs_review`, `transfer.fee_absorbed`, `deposit.needs_review`, `sanctions.list_refused` and `recovery.notice_token_mismatch` already call `reporter.capture` beside the log line; `outbox.on_dead` is logged with `err`, which `createLogger` already captures.
- `alertingLogger(base: Logger, reporter: ErrorReporter, events?: ReadonlySet<string>): Logger`. It passes every call through to `base`. An `error` call whose event is in `events` and whose fields carry no `err` also calls `reporter.message(event, fields)` (a call with `err` is already captured by `createLogger`). A reporter that throws never breaks the caller.
- `ComplianceRepo.bvnOutcomesSince(since: Date): Promise<{ answered: number; notFound: number }>`. It counts BVN `identity_checks` rows created since `since` with a final status, meaning any status but `pending`: `answered` is every such row, and `notFound` is `status = 'not_found'`.
- `BVN_SPIKE = { windowMs: 3_600_000, minNotFound: 5, minShare: 0.5 }`.
- `checkBvnSpike(deps: { uow; clock; log }, lastAlertAt: Date | null): Promise<Date | null>`. It logs `kyc.bvn_not_found_spike` at error level with `{ notFound, answered }` when both thresholds are met and `lastAlertAt` is null or an hour or more old. It returns the new `lastAlertAt`.
- `monitors` loop: every `monitorsIntervalMs` (15 minutes) it runs `checkBvnSpike`, and it beats `HealthLoop` `"monitors"` (stale after `3 × 15 min + handlerMs`).

- [ ] **Step 1: Write failing tests:**
  - `alertingLogger sends a listed error event to the reporter once`.
  - `an unlisted error event and a listed warn event are not sent`.
  - `a listed event logged with err is reported once` (through `createLogger`'s capture, never also through `message`).
  - `no event that already calls reporter.capture is in ALERT_EVENTS` (the six named above and `outbox.on_dead`).
  - `a throwing reporter never breaks the log call`.
  - `sentry message uses the event as the fingerprint and scrubs extra`.
  - `bvnOutcomesSince counts only final BVN checks since the time` (a `pending` row is not counted).
  - `five not_found of eight answered in the hour alerts` (5/8 ≥ 0.5).
  - `five not_found of twelve answered does not alert` (5/12 < 0.5).
  - `four not_found of four does not alert`.
  - `a second spike within the hour does not alert again`.
  - `the worker composes its logger through alertingLogger`, in `apps/worker/src/compose.test.ts`, and the same for the api; `loggerFromEnv("admin", …)` returns an alerting logger.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(observability): alert events reach Sentry; BVN not-found spike monitor`.

### Task 4: Unfreeze in application, confirm contacts, and finding m6

**Files:**
- Create: `packages/application/src/recovery/unfreeze.ts` (+ `unfreeze.test.ts`, against the real database as `complete.test.ts` is), and `tools/ops/src/confirm-contacts-cli.ts`
- Modify:
  - `packages/application/src/index.ts`
  - `packages/application/src/compliance/notices.ts`: move `noteOf` here from the CLI as `checkNote`
  - `tools/ops/src/cli.ts`: `runUnfreeze` and `runRecoveryRelease` call the application; new `runConfirmContacts`
  - `tools/ops/src/cli.test.ts`
  - root `package.json`: script `ops:confirm-contacts`
  - `packages/ports/src/repos.ts` and `complianceRepo.ts`: `ComplianceRepo.lastAuditAt`

**Interfaces:**
- `checkNote(raw: string | undefined): { note: string } | { error: "required" | "too_long" } | { error: "pii"; kind: "number" | "date" | "email" }`. This is the CLI's `noteOf` rule word for word (trimmed; at most 500 characters; no ID, account or phone number, no date, no email), but it returns a **code**, not copy: each caller maps its own text. The CLI maps `required` → "--note is required: why", `too_long` → "--note is at most 500 characters", and `pii` with `kind` `number`/`date`/`email` → its three existing texts, unchanged. The console maps codes in Task 13 (`reasonOf`).
- `ComplianceRepo.lastAuditAt(action: string, subjectId: string): Promise<Date | null>` replaces the CLI's raw `lastUnfreezeOf` SQL. It matches `action` **exactly** (`action = $1`, as `lastUnfreezeOf` does), never `audited`'s prefix match, so `unfreeze:read-contacts` rows never count as an unfreeze.
- `AuditActor = { actor: string }`. Task 11 widens it to `{ actor: string; adminId?: string; requestId?: string; auth?: string; category?: AuditCategory }`; this task's code passes the actor through to every audit row unchanged so the widening needs no edits here.
- `userChain(r: Repos, userId: string, now: Date): Promise<{ chain: NotMeChain; opened: boolean }>`. It is the CLI's `chainOf`, with `since` read through `lastAuditAt("unfreeze", userId)`. `opened` is true when `contactChangesOf` returned at least one change (**m6**).
- `chainRefusal(c: NotMeChain, now: Date): string[]` is the CLI's `refusalOf`, and `chainLines(c, now): string[]` is `printChain`'s lines. Both keep their texts exactly.
- `unfreezeUser(deps: { uow; clock }, i: { userId: string; actor: AuditActor; note: string; release: string[] }): Promise<{ kind: "done"; closed: number; released: number; skipped: string[]; ended: number } | { kind: "refused"; lines: string[]; opened: boolean }>`.
  - It moves `runUnfreeze`'s `--yes` transaction over unchanged, except that a user who is not frozen answers `{ kind: "not_frozen" }` (add it to the return union) instead of the refusal line `user {id} is not frozen`; the CLI prints that same line for it, and the console maps it to `NOT_FROZEN` (Task 15).
  - A refusal that opened changes writes `unfreeze:read-contacts` in its own transaction, as the CLI does today.
- `dryRunUnfreeze(deps, i: { userId; actor; note }): Promise<{ lines: string[]; held: RecoveryAttemptSummary[] }>`. It audits `unfreeze:read-contacts` whenever `opened` is true (**m6**: before this, only a non-empty chain was audited).
- `releaseRecovery(deps, i: { attemptId; actor; note }): Promise<null | string>` is `runRecoveryRelease`'s transaction. It returns the refusal text, or null.
- `confirmContacts(deps: { uow; clock }, i: { userId: string; keep: { snapshotOf: string } | "current"; actor: AuditActor; note: string }): Promise<{ kind: "done"; revoked: number; undone: number; ended: number } | { kind: "refused"; reason: "not_frozen" | "not_in_chain" | "contact_taken" }>`. One transaction:
  1. `lockCashoutProfile`. If the user is not frozen, refuse `not_frozen`.
  2. `userChain`. With `snapshotOf`, the change must be in `chain.chain`, or refuse `not_in_chain`.
  3. With `snapshotOf`: `restoreContacts(userId, change.oldContacts)`. Any skipped kind throws, which rolls back, and the answer is `contact_taken`.
  4. `revokeAllSessions`.
  5. `markUndone(id, now)` for each `chain.live` change.
  6. `advanceAttempt(heldId, ["awaiting_review"], { step: "dead" })` for each held recovery.
  7. `setFrozen(userId, null)`, and close every open `not_me` case.
  8. Audit `contacts:confirm` (note: the kept change id or `current`, plus the given note), then `unfreeze`.
- CLI usage: `pnpm ops:confirm-contacts <username> (--snapshot <changeId> | --current) --note <text> [--yes]`.
  - Without `--yes`, it prints `dryRunUnfreeze`'s lines, the account's current contacts masked, each chain change's snapshot masked, and "confirm-contacts is the founder's: run it only after calling the owner on the snapshot you keep". That read is audited.
  - With `--yes`, it runs `confirmContacts` and prints `user {id}: contacts confirmed ({snapshot|current}); {n} session(s) revoked, {u} change(s) undone, {e} held recovery(ies) ended; unfrozen`.

- [ ] **Step 1: Write failing tests:**
  - `the dry run audits the read when the only change is outside the window` (m6: one change 40 days old, chain empty; assert one `unfreeze:read-contacts` row).
  - `unfreezeUser refuses a live chain and changes nothing but the read audit`.
  - `confirmContacts restores the chosen snapshot, revokes sessions, undoes live changes, ends held recoveries and unfreezes in one transaction`. Assert: contacts equal the snapshot; sessions revoked; `undone_at` is set on each live change; attempts are `dead`; `frozen_at` is null; `not_me` cases are closed; audit rows `contacts:confirm` then `unfreeze`.
  - `after confirmContacts the next unfreeze chain starts empty` (the `unfreeze` row resets `since`).
  - `confirmContacts with a change outside the chain is refused not_in_chain`.
  - `confirmContacts rolls back when a snapshot contact now belongs to another user`.
  - `confirmContacts --current keeps the contacts and still unfreezes`.
  - `confirmContacts on a user who is not frozen is refused`.
  - CLI: `ops:confirm-contacts without --yes prints masked snapshots and audits the read`.
  - CLI: `ops:confirm-contacts refuses a note with a phone number`.
  - `checkNote returns required, too_long and pii codes, and the CLI still prints its old texts`.
  - `lastAuditAt matches the action exactly` (an `unfreeze:read-contacts` row after the last `unfreeze` does not move `since`).
  - Every existing `runUnfreeze` and `runRecoveryRelease` CLI test still passes unchanged.
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/application --filter=@settle/tool-ops`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement. Move code rather than copy it: the CLI keeps argument parsing and printing only. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(ops): confirm-contacts for the founder; unfreeze in application; audit every contact-change read`.

### Task 5: Contracts, config and error codes

**Files:**
- Create:
  - `packages/persistence/migrations/0035_config_recon.sql`
  - `packages/persistence/src/migration0035.test.ts`
  - `packages/contracts/src/admin.ts` (+ test)
- Modify:
  - `packages/contracts/src/config.ts` (+ test)
  - `packages/contracts/src/ledger.ts`
  - `packages/domain/src/ledger/accounts.ts`
  - `packages/contracts/src/errors.ts`
  - `apps/api/src/middleware/errors.ts` (+ test)
  - `packages/contracts/src/notifications.ts` (+ test)
  - `packages/contracts/src/index.ts`

**Interfaces:**
- **`riskSettingsShape` gains** the following. Each carries a **schema default equal to its seed** (zod `.default(seed)`), so `CONFIG_SHAPES` (used by `ConfigRepo.effective` and `insert`) and `CONFIG_READ_SHAPES` (used by `atVersion`) both fill a missing key with its seed, the same effect `ADDED_RISK_KEYS` has for `atVersion`. Each is also added to `ADDED_RISK_KEYS`. No existing test fixture that writes a full `risk_settings` value has to change.

  | Key | Type and bounds | Seed |
  |---|---|---|
  | `reconInfoBelowUsd` | positive usd | `"1.00"` |
  | `reconStuckSeconds` | int, 300–86 400 | `1800` |
  | `reconPayoutFeeAllowanceUsd` | positive usd | `"0.50"` |
  | `adjustmentOwnerAboveUsd` | positive usd | `"100.00"` |
  | `adjustmentMaxUsd` | positive usd, at least `adjustmentOwnerAboveUsd` | `"10000.00"` (a proposal above it is refused) |

- **`0035_config_recon.sql`:**
  - seeds a new `risk_settings` version as `0020` does: `c.value || '{...}'::jsonb` over the latest version, with actor `migration` (as `0020`, `0026`, `0028` and `0029` do) and reason `phase 6 reconciliation settings`;
  - replaces `ledger_accounts_kind_check` (as `0015` does) to add `settle_suspense` and `settle_losses`.
- **`AccountKind`** gains `"settle_suspense"` and `"settle_losses"`. `normalSide`: `settle_losses` is debit-normal, `settle_suspense` credit-normal.
- **Account key builders:** `settleSuspense()` gives `"settle:suspense"`, `settleLosses()` gives `"settle:losses"`, `externalFeeSweeps()` gives `"external:fee_sweeps"`.
- **`contracts/src/admin.ts`:**
  - `ADMIN_ROLES = ["owner", "operations", "support", "read_only"] as const`, with labels "Owner", "Operations", "Support", "Read-only".
  - `ADMIN_PERMISSIONS`: a record from permission key to the roles allowed, with the D16 rows. 19 keys, in this order, with these exact role sets (O = owner, Op = operations, S = support, R = read_only) and labels:

    | Key | Roles | Label |
    |---|---|---|
    | `view` | O, Op, S, R | See users, money movements and reconciliation |
    | `audit.read` | O, Op, S, R | Read the audit log |
    | `notes.add` | O, Op, S | Add internal notes |
    | `codes.unlock` | O, Op, S | Unlock code lockouts |
    | `wallet.reprovision` | O, Op, S | Resend wallet provisioning |
    | `recon.escalate` | O, Op, S | Escalate discrepancies |
    | `users.freeze` | O, Op | Suspend or reinstate users (design label; the console says Freeze) |
    | `recon.resolve` | O, Op | Resolve discrepancies |
    | `adjustments.propose` | O, Op | Post ledger adjustments |
    | `adjustments.approve` | O, Op | Approve ledger adjustments |
    | `config.fees` | O, Op | Change fees and limits (`money: true`) |
    | `config.flags` | O, Op | Change feature flags (`money: true`) |
    | `config.kill` | O, Op | Use kill switches (`money: true`) |
    | `team.manage` | O | Invite admins and change roles |
    | `pii.reveal` | O, Op, S | Reveal personal data |
    | `cases.decide` | O, Op | Decide compliance cases |
    | `users.unfreeze` | O, Op | Unfreeze users |
    | `contacts.confirm` | O | Confirm contacts |
    | `passkeys.own` | O, Op, S, R | Manage your own passkeys |
  - `can(role: AdminRole, perm: AdminPermission): boolean`.
  - `AdminActor = { adminId: string; role: AdminRole; name: string; sessionId: string; requestId: string; auth: string }`: who is acting, from the session (Task 12 resolves everything but `requestId`; Task 13's middleware adds it); Tasks 10 and 15 take it.
  - `AdminMe = { id; name; email; role: AdminRole; permissions: AdminPermission[]; sudoUntil: string }`.
  - `NEEDS_SUDO: ReadonlySet<AdminPermission>`: every write permission except `notes.add` and `recon.escalate`.
  - `CONFIG_EDITABLE`: an array of `{ kind; path: string[]; label; help; unit: "bps" | "usd" | "seconds"; min; max; perm: AdminPermission }`. `perm` is required: `config.fees` for every row except `risk_settings.adjustmentOwnerAboveUsd` and `risk_settings.adjustmentMaxUsd`, which gate approvals (D9) and use `team.manage`, so only an Owner may change them. Labels and help come from the design where it has them: "Cash-out fee" / "Taken from the amount cashed out. Shown to users as an amount.", and "Minimum cash-out" / "Smallest cash-out a user can start." The rows:
    - `fee_schedule.cashoutFeeBps` (0–500)
    - `risk_settings.minCashoutUsd`
    - `risk_settings.minSendUsd`
    - `risk_settings.quoteTtlSeconds`
    - for each tier, `limit_tiers.tiers.{n}.dailyUsd`, `perTxUsd` and `inDailyUsd`
    - the five Phase 6 risk keys
  - View types used by Tasks 14–19:
    - `AdminMe`
    - `OverviewView`
    - `AdminUserRow` and `AdminUserDetail`
    - `JournalRow` and `JournalEntryView`
    - `ReconRunView`, `ReconCaseView` and `ReconCaseEvent`
    - `AdjustmentView`
    - `ComplianceCaseView`
    - `AuditRowView`
    - `TeamMemberView`
    - `PasskeyView`
    - `ConfigView` and `ConfigHistoryRow`
    Every amount in them is a decimal string. Every view type carries `actions: AdminPermission[]` (what the viewing admin may do here, computed with `can`). A view's journal legs (`JournalRow.legs`, `AdjustmentView.legs`) are `{ debits: string[]; credits: string[] }`, listing every account an entry posts to, so a 3–5 posting entry is shown whole. Other fields are listed in the tasks that fill them.
- **New `ErrorCode`s:**

  | Code | Status |
  |---|---|
  | `ADMIN_SIGNIN_FAILED` | 401 |
  | `ADMIN_SESSION_EXPIRED` | 401 |
  | `ADMIN_FORBIDDEN` | 403 |
  | `ADMIN_SUDO_REQUIRED` | 403 |
  | `ADMIN_REASON_REQUIRED` | 422 |
  | `ADMIN_REASON_PII` | 422 |
  | `ADMIN_INVITE_INVALID` | 410 |
  | `ADMIN_LAST_OWNER` | 409 |
  | `ADMIN_LAST_PASSKEY` | 409 |
  | `RECON_RUNNING` | 409 |
  | `RECON_CASE_RESOLVED` | 409 |
  | `ADJUSTMENT_SAME_ADMIN` | 409 |
  | `ADJUSTMENT_NEEDS_OWNER` | 403 |
  | `ADJUSTMENT_NOT_PENDING` | 409 |
  | `ADJUSTMENT_INSUFFICIENT` | 422 |
  | `ADJUSTMENT_EXPIRED` | 410 |
  | `ADJUSTMENT_TOO_LARGE` | 422 |
  | `CONFIG_SCHEDULE_PENDING` | 409 |
  | `CONFIG_INVALID` | 422 |
  | `CONFIG_UNCHANGED` | 409 |
  | `CONFIG_CONFIRM_REQUIRED` | 422 |
  | `UNFREEZE_REFUSED` | 409 |
  | `NOT_FROZEN` | 409 |

  No `CONTACT_TAKEN`: a confirm-contacts snapshot whose contact now belongs to someone else reuses the existing `CONTACT_IN_USE`. Other refusals reuse existing codes: `CONFLICT` (reprovision on a ready wallet; a config change whose `baseVersion` has moved), `ADMIN_FORBIDDEN` (changing your own role; cancel by anyone but the maker), `VALIDATION` (a kill call for a key that is not a kill switch; a confirm-contacts change outside the chain).
- **`NotifyTemplate`** gains `admin_invite`, by email only.
  - Subject: "You're invited to Settle Admin".
  - Text: "{inviter} invited you to Settle Admin as {role}. Create your passkey within 48 hours: {link}. If you weren't expecting this, you can ignore this email."

- [ ] **Step 1: Write failing tests:**
  - `adjustmentMaxUsd must be at least adjustmentOwnerAboveUsd`.
  - `a risk_settings value without the recon keys parses with the seeded defaults` (through both `CONFIG_SHAPES` and `CONFIG_READ_SHAPES`; a stored key wins).
  - `a risk_settings version stored before 0035 reads the seeded recon defaults`.
  - `the migration copies owner-set values and adds the recon keys` (`migration0035.test.ts`; the new version's actor is `migration`).
  - `ledger_accounts accepts settle_suspense and settle_losses`.
  - `can matches the permission matrix for every role`. A table test over **every key of `ADMIN_PERMISSIONS` (19)**, each with its exact role set from the table above, asserting `can(role, key)` for all four roles and that the key list has exactly 19 entries.
  - `every write permission but notes.add and recon.escalate needs sudo`.
  - `every CONFIG_EDITABLE path exists in its shape`.
  - `every CONFIG_EDITABLE entry names a permission, and the adjustment keys are Owner-only` (`can("operations", perm)` is false for `adjustmentOwnerAboveUsd` and `adjustmentMaxUsd`, true for `cashoutFeeBps`).
  - `admin_invite renders the link and the role, with no exclamation mark`.
  - `every new error code maps to its status`.
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/contracts --filter=@settle/persistence --filter=@settle/domain --filter=@settle/api`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline over the whole repo (application and tools included, since `riskSettingsShape` is read everywhere). Expected: pass, with no fixture edits.
- [ ] **Step 4:** Commit `feat(config): reconciliation settings, admin roles and permissions, new ledger accounts`.

### Task 6: `ChainObserver.tokenBalances`

**Files:**
- Modify:
  - `packages/ports/src/providers.ts`
  - `packages/adapter-evm/src/observer.ts` (+ `observer.test.ts`)
  - `packages/adapter-evm/src/rpc.ts` (+ test): `RpcClient` has only `call()` today; add `batch(calls: Array<{ method: string; params: unknown[] }>): Promise<Outcome<Array<{ ok: true; result: unknown } | { ok: false }>>>`, one HTTP POST, never throws; a transport, HTTP or whole-response shape failure is `unknown`, and a per-item JSON-RPC error is `{ ok: false }`
  - `packages/fakes/src/fakeChain.ts` (+ `packages/fakes/src/fakes.test.ts`)
  - `packages/fakes/src/conformance/chainObserver.ts`
  - every hand-written `ChainObserver` test double, which must gain `tokenBalances` or typecheck fails: `apps/worker/src/handlers/transferSend.test.ts` (`observerWith`), `packages/application/src/transfers/transfers.unit.test.ts` (`chainOf`), `packages/application/src/deposits/deposits.test.ts` (`observerWith` and the inline observers), and any other `ChainObserver` literal `pnpm typecheck` finds (`apps/worker/src/worker.test.ts`, `apps/worker/src/loops/payoutPoll.test.ts`, `packages/application/src/transfers/send.test.ts` if they build one)
- Create: `packages/adapter-evm/src/fixtures/balanceOf-batch.json`, holding recorded JSON-RPC batch responses with the addresses replaced.

**Interfaces:**
- `ChainObserver.tokenBalances(chain: Chain, addresses: string[], atBlock: bigint): Promise<Outcome<Array<{ address: string; asset: Asset; amount: Usd }>>>`.
  - It covers every enabled token in `TOKENS` for `chain`.
  - It returns one entry per address and token it read. An address it could not read is left out.
  - It takes at most `MAX_ADDRESSES` (50) addresses per call.
  - The EVM adapter sends one JSON-RPC batch (`RpcClient.batch`) of `eth_call balanceOf(address)` at `atBlock`.
  - A batch error is `unknown`. A single failed item leaves that address out.
- **Fake (`tokenBalances` derives balances from what the fake already records):** an address's balance at `atBlock` is the sum of the confirmed transfers `emit` recorded with `to` = that address, minus those with `from` = that address, at block ≤ `atBlock` (the fake wallet's sends and fees and the fake offramp's refunds already go through `chain.emit` with `from`). So a funded wallet on staging-on-fakes and in e2e reads what the ledger expects, and opens no case.
  - `setBalance(chain, address, asset, amount)` is a test override only: it pins that address's balance (latest override wins) on top of the derived value.
  - `clearBalances()` drops every override. `FakeStore` never deletes entries, so it writes a reset marker, and overrides older than the latest marker are ignored.
  - An address ending `dead` is always left out (an unreadable wallet).

- [ ] **Step 1: Write failing tests:**
  - `balances are read at the pinned block` (assert the `eth_call` block tag is `0x` plus the hex of `atBlock`).
  - `a failed item omits that address and keeps the rest`.
  - `a batch timeout is unknown`.
  - `a balance scales by the token's decimals` (6 → as-is).
  - `more than 50 addresses is rejected before any call`.
  - `rpc batch sends one request and maps a per-item error to not ok`; `rpc batch transport failure is unknown`.
  - Fake: `the fake reads a wallet's balance from its recorded deposits and transfers out at the pinned block` (emit 100 in at block 10, 40 out at block 12: 100 at block 11, 60 at block 12).
  - Fake: `setBalance overrides the derived balance and clearBalances restores it`.
  - Conformance: `tokenBalances returns an Outcome and never reports an unread address as zero`, run against the fake and the EVM adapter with a stub fetch.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(ports): read stablecoin balances on chain at a pinned block`.

### Task 7: Domain rules for reconciliation and adjustments

**Files:**
- Create:
  - `packages/domain/src/recon/variance.ts` (+ test)
  - `packages/domain/src/ledger/adjustmentEntries.ts` (+ test)
- Modify: `packages/domain/src/index.ts`

**Interfaces:**
- `walletVariance(i: { ledger: Usd; chain: Usd; inFlightMax: Usd }): { direction: "none" | "shortfall" | "surplus"; amount: Usd }`. The algorithm (D3):

```ts
const d = i.ledger - i.chain;
if (d < 0n) return { direction: "surplus", amount: usd(-d) };            // chain holds money the ledger never credited
if (d > i.inFlightMax) return { direction: "shortfall", amount: usd(d - i.inFlightMax) };
return { direction: "none", amount: usd(0n) };
```

- `ReconKind = "wallet_shortfall" | "wallet_surplus" | "fee_wallet" | "negative_balance" | "reserve_mismatch" | "payout_mismatch" | "stuck_payout" | "stuck_transfer" | "unsupported_asset"`.
- `reconSeverity(kind: ReconKind, amount: Usd, infoBelow: Usd): "critical" | "warn" | "info"` (D4).
  - `negative_balance`, `reserve_mismatch` and `payout_mismatch` are always `critical`.
  - `wallet_shortfall` is `critical` when the amount is at least `infoBelow`, otherwise `info`.
  - `unsupported_asset` is always `warn` (its amount is raw token units, not USD).
  - Every other kind is `info` below `infoBelow` and `warn` from it.
- `opensCase(prev: { direction: string } | null, cur: { direction: string }): boolean`. It is true only when `cur.direction !== "none"` and `prev?.direction === cur.direction`. `prev` is the subject's reading in the most recent earlier run (completed or partial) that **read** that subject (Task 8 `previousReading`); runs that left it unchecked are skipped, so they neither advance nor reset the streak (D4). Used for `wallet_shortfall`, `wallet_surplus` and `fee_wallet`.
- `reconRunLabel(startedAt: Date): string` gives `REC-{MMDD}-{HHmm}` in Lagos time (WAT).
- `AdjustmentSpec`:
  - `{ template: "credit_user" | "debit_user"; userId; holderKey; amount }`
  - `{ template: "holder_loss" | "holder_surplus"; holderKey; amount }`
  - `{ template: "suspense_to_user"; userId; amount }`
  - `{ template: "fee_wallet_sweep"; amount }`
- `adjustmentEntry(spec: AdjustmentSpec, adjustmentId: string): JournalDraft`. The postings (positive is a debit):

  | Template | Debit | Credit |
  |---|---|---|
  | `credit_user` | holder | `user:{id}:available` |
  | `debit_user` | `user:{id}:available` | holder |
  | `holder_loss` | `settle:losses` | holder |
  | `holder_surplus` | holder | `settle:suspense` |
  | `suspense_to_user` | `settle:suspense` | `user:{id}:available` |
  | `fee_wallet_sweep` | `external:fee_sweeps` | `settle:fee_wallet` |

  - The amount must be positive.
  - `holderKey` must start with `holder:`.
  - The kind is `adjustment` and the idempotency key `adjustment:{id}`.
  - The cause is `{ adjustmentId, template }`.
- `reverseEntry(original: JournalDraft, adjustmentId: string): JournalDraft` negates every posting, and its cause is `{ adjustmentId, template: "reverse", reverses: original.cause.adjustmentId }`.
- `needsOwner(amount: Usd, ownerAbove: Usd): boolean` is `amount >= ownerAbove`.

- [ ] **Step 1: Write failing tests:**

```ts
expect(walletVariance({ ledger: usd(100n), chain: usd(100n), inFlightMax: usd(0n) })).toEqual({ direction: "none", amount: 0n });
expect(walletVariance({ ledger: usd(100n), chain: usd(40n), inFlightMax: usd(60n) })).toEqual({ direction: "none", amount: 0n });
expect(walletVariance({ ledger: usd(100n), chain: usd(30n), inFlightMax: usd(60n) })).toEqual({ direction: "shortfall", amount: 10n });
expect(walletVariance({ ledger: usd(100n), chain: usd(130n), inFlightMax: usd(60n) })).toEqual({ direction: "surplus", amount: 30n });
expect(reconSeverity("wallet_shortfall", usd(1_000_000n), usd(1_000_000n))).toBe("critical");
expect(reconSeverity("wallet_shortfall", usd(999_999n), usd(1_000_000n))).toBe("info");
expect(reconSeverity("wallet_surplus", usd(5_000_000n), usd(1_000_000n))).toBe("warn");
expect(reconSeverity("negative_balance", usd(1n), usd(1_000_000n))).toBe("critical");
expect(reconSeverity("unsupported_asset", usd(1n), usd(1_000_000n))).toBe("warn");
expect(opensCase(null, { direction: "shortfall" })).toBe(false);
expect(opensCase({ direction: "surplus" }, { direction: "shortfall" })).toBe(false);
expect(opensCase({ direction: "shortfall" }, { direction: "shortfall" })).toBe(true);
expect(reconRunLabel(new Date("2026-11-16T13:30:00Z"))).toBe("REC-1116-1430");
expect(adjustmentEntry({ template: "credit_user", userId: "u1", holderKey: "holder:onswitch:acc1:USDC", amount: usd(75_000_000n) }, "a1")).toEqual({
  kind: "adjustment", idempotencyKey: "adjustment:a1",
  postings: [{ accountKey: "holder:onswitch:acc1:USDC", amount: 75_000_000n }, { accountKey: "user:u1:available", amount: -75_000_000n }],
  cause: { adjustmentId: "a1", template: "credit_user" },
});
expect(() => adjustmentEntry({ template: "holder_loss", holderKey: "user:u1:available", amount: usd(1n) }, "a2")).toThrow(RangeError);
expect(reverseEntry(adjustmentEntry({ template: "fee_wallet_sweep", amount: usd(5n) }, "a3"), "a4").postings)
  .toEqual([{ accountKey: "external:fee_sweeps", amount: -5n }, { accountKey: "settle:fee_wallet", amount: 5n }]);
expect(needsOwner(usd(100_000_000n), usd(100_000_000n))).toBe(true);
```

  Also a property test: `every template's entry balances and never touches a reserved account`.
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/domain`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline (`pnpm turbo build typecheck lint test --concurrency=2 && pnpm depcruise`). Expected: pass.
- [ ] **Step 4:** Commit `feat(domain): variance, severity and adjustment templates`.

### Task 8: Persistence for runs, cases and adjustments

**Files:**
- Create:
  - `packages/persistence/migrations/0036_recon.sql`
  - `packages/persistence/src/schema/recon.ts`
  - `packages/persistence/src/repos/reconRepo.ts` (+ test)
  - `packages/persistence/src/repos/adjustmentRepo.ts` (+ test)
- Modify:
  - `packages/persistence/src/schema/index.ts`, `uow.ts`, `index.ts`
  - `packages/persistence/src/schema/payouts.ts` (`reconCheckedAt`)
  - `packages/ports/src/repos.ts` (`ReconRepo`, `AdjustmentRepo`, and in `Repos`: `recon`, `adjustments`; `RetentionKind` gains `recon_observations`)
  - `packages/persistence/src/repos/opsRepo.ts` (+ `opsRepo.test.ts`): `purgeBatch` handles `recon_observations` (rows older than 30 days by `at`)

**Interfaces:**
- **`0036_recon.sql` tables:**
  - `recon_runs`: `id uuid`, `label NULL` (set at start), `trigger` (`scheduled` \| `manual`), `requested_by uuid NULL`, `requested_at NULL`, `started_at NULL`, `finished_at`, `status` (`requested` \| `running` \| `completed` \| `partial` \| `failed`), `block_number numeric`, `wallets_checked`, `wallets_unchecked`, `found`, `opened`, `error_code`, `ledger_total numeric NULL` and `chain_total numeric NULL` (the sums of the holder balances and on-chain balances of the wallets checked in this run; the Overview's "Money held" reads them).
    - `CREATE UNIQUE INDEX recon_runs_one_running ON recon_runs ((true)) WHERE status = 'running'`.
    - `CREATE UNIQUE INDEX recon_runs_one_requested ON recon_runs ((true)) WHERE status = 'requested'`.
  - `recon_observations`: `run_id`, `kind`, `subject_key`, `direction` (`shortfall` \| `surplus` \| `none` \| `unchecked`), `amount numeric`, `ledger numeric`, `chain numeric`, `in_flight numeric`, `at`.
    - Primary key `(run_id, kind, subject_key)`.
    - Stored: unexplained observations, observations of subjects with an unresolved case, and an `unchecked` row for every wallet or fee wallet the run could not read (so a later run can tell "not read" from "read and fine", D4).
    - Retention purges rows older than 30 days (`recon_observations` in `RetentionKind`, purged by `opsRepo.purgeBatch`).
  - `recon_cases`: `id uuid`, `serial text UNIQUE` (`'D-' || nextval('recon_case_serial')`, starting at 1001), `kind`, `subject_key`, `user_id uuid NULL`, `severity`, `status` (`open` \| `escalated` \| `resolved`), `amount numeric`, `ledger numeric NULL`, `chain numeric NULL`, `opened_run_id`, `last_run_id`, `opened_at`, `cleared_at NULL`, `escalated_by`, `escalated_at`, `resolved_by`, `resolved_at`, `resolution_note`, `adjustment_id NULL`.
    - Unique `(kind, subject_key) WHERE status <> 'resolved'`.
    - A trigger keeps a resolved case resolved.
  - `recon_case_events`: append-only, using the `ops_audit_append_only` pattern. Columns `case_id`, `at`, `actor`, `event` (`opened` \| `seen` \| `cleared` \| `escalated` \| `resolved` \| `adjustment_proposed` \| `adjustment_posted` \| `adjustment_rejected` \| `adjustment_cancelled`), `detail jsonb`.
  - `adjustments`: `id uuid`, `serial` (`'ADJ-' || nextval('adjustment_serial')`), `template`, `spec jsonb`, `amount numeric CHECK (amount > 0)`, `user_id NULL`, `recon_case_id NULL`, `reverses_id NULL REFERENCES adjustments`, `reason`, `proposed_by uuid NOT NULL`, `proposed_at`, `status` (`proposed` \| `approved` \| `rejected` \| `cancelled`), `decided_by NULL`, `decided_at NULL`, `decision_note NULL`, `entry_id uuid NULL`.
    - `CHECK (status NOT IN ('approved','rejected') OR decided_by <> proposed_by)`: the maker may never approve or reject, but may cancel their own proposal, and expiry (which sets `decided_by = NULL`) passes.
    - A trigger allows status changes only from `proposed`; allows `entry_id` to change once, from null, and only while `status = 'approved'`; and keeps `spec`, `amount` and `proposed_by` immutable.
    - `UNIQUE (reverses_id) WHERE status IN ('proposed','approved')`: one live reversal at a time.
  - `payouts.recon_checked_at timestamptz NULL`, with `GRANT UPDATE (recon_checked_at)` to `settle_app`.
  - **Journal guard:** `journal_entries_adjustment_guard`, BEFORE INSERT. When `NEW.kind = 'adjustment'`, it requires an `adjustments` row with `'adjustment:' || id = NEW.idempotency_key` and `status = 'approved'`. Otherwise it raises `insufficient_privilege`. This binds the owner too.
  - **Grants to `settle_app`:**
    - `SELECT` on the four recon tables (`recon_runs`, `recon_observations`, `recon_cases`, `recon_case_events`) and on `adjustments`;
    - `INSERT` on `recon_runs`, `recon_observations`, `recon_cases` and `recon_case_events`;
    - `USAGE` on the sequence `recon_case_serial` (the `serial` default calls `nextval`);
    - `UPDATE` on the run's status columns (`label`, `started_at`, `status`, `finished_at`, `block_number`, `wallets_checked`, `wallets_unchecked`, `found`, `opened`, `error_code`, `ledger_total`, `chain_total`) and on the case's `last_run_id`, `amount`, `ledger`, `chain`, `severity` and `cleared_at`;
    - `DELETE` on `recon_observations` (retention).
    - No write on `adjustments` and no `USAGE` on `adjustment_serial`. Task 11 grants those to `settle_admin`.
- **`ReconRepo`:**
  - `requestRun({ id, requestedBy, at }): Promise<boolean>`: inserts a `requested` row (trigger `manual`); false (nothing written) when a run is already requested (`recon_runs_one_requested`) or the id exists.
  - `activeRun(): Promise<{ id; status: "requested" | "running" } | null>`.
  - `nextRequested(): Promise<{ id; requestedBy } | null>`.
  - `startRun({ id, label, trigger, requestedBy, startedAt, staleBefore }): Promise<boolean>`. One transaction:
    1. every `running` run with `started_at < staleBefore` is marked `failed`, `error_code 'abandoned'`, `finished_at = startedAt` (the caller passes `staleBefore = startedAt − (RECON_PASS_TIMEOUT_MS + 5 min)`);
    2. if a `requested` row with this `id` exists it becomes `running` with `label` and `started_at`; otherwise a `running` row is inserted;
    3. false (nothing changed but step 1) when another run is still running (`recon_runs_one_running`).
  - `finishRun(id, { status, finishedAt, blockNumber, walletsChecked, walletsUnchecked, found, opened, errorCode, ledgerTotal, chainTotal })`.
  - `recentRuns(limit)`.
  - `lastFinished(n): Promise<Array<{ id; status; finishedAt }>>`.
  - `lastHeld(): Promise<{ ledgerTotal; chainTotal; walletsUnchecked; finishedAt; label } | null>`: from the latest `completed` or `partial` run.
  - `previousReading(kind, subjectKey, beforeStartedAt): Promise<{ direction: "shortfall" | "surplus" | "none" } | null>`: the most recent earlier `completed` or `partial` run that has no `unchecked` observation for the subject gives its observation's direction, or `none` when it stored none (read and explained); null when no earlier run read it (D4).
  - `reconWallets(chain): Promise<Array<{ userId; provider; providerAccountId; address }>>`.
  - `holderBalances(): Promise<Map<string, Usd>>`.
  - `inFlightByHolder(feeAllowance: Usd): Promise<Map<string, Usd>>`, per D3, in SQL:
    - payouts in `funding`, `funding_unknown`, `funded`, `processing`, `returning` and `needs_review` with no `payout:{id}:complete|sent|late_sent` entry: amount plus `feeAllowance`;
    - transfers in `sending`, `send_unknown` and `send_unseen`: amount plus `buffer_usd` (the column `transferReserveEntry` reserves on top of the amount; there is no `fee_reserved`);
    - transfers in `sent` with no `transfer:{id}:complete` entry: `buffer_usd` only.
  - `negativeUserBalances(): Promise<Array<{ accountKey; userId; amount }>>`.
  - `reserveMismatches(): Promise<Array<{ userId; reserved; open }>>`.
  - `payoutsToReconcile(terminalBefore, limit): Promise<Array<{ id; state }>>`, for terminal payouts other than `needs_review` with `recon_checked_at` null. `payouts` has no `provider_ref` column: the offramp reference is our payout id (`OfframpProvider.status(payoutId)`).
  - `markPayoutReconciled(id, at)`.
  - `stuck(before): Promise<Array<{ kind: "stuck_payout" | "stuck_transfer"; id; userId; amount; since }>>`.
  - `unsupportedDeposits(): Promise<Array<{ id; userId; rawAmount; tokenContract }>>`.
  - `observe(o)`.
  - `observation(runId, kind, subjectKey)`.
  - `openOrUpdateCase(c): Promise<{ caseId; serial; opened: boolean }>`: it inserts with `ON CONFLICT` on the partial unique index, or updates `last_run_id` and the amounts. It appends `opened` or `seen`. When the existing case has `cleared_at` set (the variance came back), it resets `cleared_at` to null and appends `seen` with `detail.recurred: true`.
  - `markCleared(kind, subjectKey, runId, at)`: it sets `cleared_at` once (no-op when already set) and appends `cleared`. Never called for `payout_mismatch` (a check-once kind, D7).
  - `unresolvedSubjects(kind): Promise<string[]>`.
  - `escalate(serial, by, note, at)`.
  - `resolve(serial, { by, note, at, adjustmentId? }): Promise<boolean>`.
  - `caseBySerial(serial)`.
  - `listCases({ status?, severity? })`.
  - `caseEvents(caseId)`.
  - `appendCaseEvent(caseId, e)`.
- **`AdjustmentRepo`:**
  - `propose(a): Promise<{ id; serial }>`.
  - `get(idOrSerial)`.
  - `list({ status? })`.
  - `forUpdate(serial)`.
  - `decide(id, { status: "approved" | "rejected" | "cancelled"; by: string | null; at; note }): Promise<boolean>`, only from `proposed` (false otherwise).
  - `setEntry(id, entryId): Promise<boolean>`: sets `entry_id` only when `status = 'approved'` and `entry_id` is null (false otherwise). Called after `ledger.post`, because the journal guard needs the row `approved` before the post.

- [ ] **Step 1: Write failing tests** against the real database:
  - `a second running run is refused`.
  - `a requested run is recorded once and started by startRun with its id` (a second `requestRun` while one is requested returns false).
  - `a running run past its deadline plus 5 minutes is marked failed (abandoned) and the next start proceeds` (insert a `running` row started 16 minutes ago; `startRun` returns true; the old row is `failed`, `error_code 'abandoned'`).
  - `previousReading skips runs that left the subject unchecked and reads none for a run that explained it`.
  - `one unresolved case per kind and subject, and a resolved case stays resolved`.
  - `openOrUpdateCase on an existing unresolved case updates it through ON CONFLICT and appends seen` (one row, two events).
  - `markCleared sets cleared_at once` (a second call leaves the first time and appends nothing).
  - `a cleared case seen again has cleared_at reset`.
  - `case events are append-only, even for the owner`.
  - `the database refuses an approval or rejection decided by the maker`.
  - `the maker can cancel their own proposal, and an expiry with decided_by null passes`.
  - `setEntry sets entry_id once on an approved row and refuses a proposed one`.
  - `the app role can take a case serial` (`USAGE` on `recon_case_serial`: insert a case as `settle_app_login`).
  - `retention purges recon_observations older than 30 days` (`opsRepo.test.ts`).
  - `an adjustment journal entry without an approved row is refused, even for the owner`.
  - `an approved adjustment's entry posts`.
  - `an adjustment's spec and amount cannot change`.
  - `inFlightByHolder counts a funded payout's amount plus the allowance and ignores a completed one`.
  - `reserveMismatches finds a reserved balance with no open payout or transfer`.
  - `the app role can update a case's run fields but not resolve it` (`resolved_by` is not granted).
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/persistence`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(persistence): reconciliation runs, cases and two-person adjustments`.

### Task 9: The reconciliation run and its loop

**Files:**
- Create:
  - `packages/application/src/recon/run.ts` (+ `run.test.ts`, against the real database with the fakes)
  - `packages/application/src/recon/index.ts`
  - `apps/worker/src/loops/recon.ts` (+ test)
  - `apps/worker/src/handlers/reconRun.ts` (+ test)
- Modify:
  - `packages/application/src/index.ts`
  - `apps/worker/src/worker.ts`, `apps/worker/src/health.ts` (`HealthLoop` gains `"recon"`, also in `createHealthTracker`'s `last` literal, stale after `3 × 15 min + RECON_PASS_TIMEOUT_MS`)
  - `apps/worker/src/types.ts` (`reconTickMs`, default `30_000`, and `reconSlotMinutes`, default `15`; no `reconIntervalMs`)
  - `apps/worker/src/loops/outbox.ts` (the `ROUTES` entry for the topic `recon.run`; topics live there, not in `compose.ts`)
  - `apps/worker/src/compose.ts` (wires the recon loop and the handler's deps)
  - `apps/worker/src/loops/retention.ts`

**Interfaces:**
- `RECON_PASS_TIMEOUT_MS = 600_000`, `PAYOUT_RECON_BATCH = 50`, `PAYOUT_RECON_SETTLE_MS = 600_000`.
- `runReconciliation(deps: { uow; clock; observer: ChainObserver; wallet: WalletProvider; offramp: OfframpProvider; feeRecipient: string; chains: readonly Chain[]; log; signal?: AbortSignal }, i: { runId: string; trigger: "scheduled" | "manual"; requestedBy: string | null }): Promise<{ status: "completed" | "partial" | "failed" | "busy"; found: number; opened: number }>`.
  - It calls `startRun({ …, staleBefore: now − (RECON_PASS_TIMEOUT_MS + 300_000) })`, so a run left `running` by a crashed worker is marked `failed` (`abandoned`) and this run proceeds (Task 8). `busy` means `startRun` answered false.
  - **Per chain:**
    1. `head` minus `REQUIRED_CONFIRMATIONS` gives `B`.
    2. Read `reconWallets` and call `tokenBalances` in batches of 50 at `B`.
    3. For each wallet read, compare `holder:{provider}:{account}:USDC` from `holderBalances` with the chain amount, using `inFlightByHolder`.
    4. Wallets that are missing are counted as unchecked and observed with direction `unchecked`. Their unresolved cases are neither seen nor cleared, and their streak neither advances nor resets (D4).
    5. Sum the checked wallets' ledger and chain amounts into the run's `ledgerTotal` and `chainTotal` (`finishRun`).
  - **Fee wallet:** `settle:fee_wallet` against `feeRecipient` at `B`, as kind `fee_wallet`. It is explained only when equal, and it uses the same two-run rule as the wallets (`opensCase` with `previousReading`). An unread fee wallet is `unchecked`.
  - **Then:** `negativeUserBalances`, `reserveMismatches`, `stuck(now − reconStuckSeconds)` and `unsupportedDeposits`.
  - **Payouts:** `payoutsToReconcile(now − PAYOUT_RECON_SETTLE_MS, 50)`, then `offramp.status(payout.id)` for each (the payout id is the offramp reference; there is no `provider_ref` column).
    - ours `completed` matches provider `completed`;
    - ours `failed` or `returned` matches provider `failed`, `reversed` or `blocked`;
    - anything else is a `payout_mismatch`;
    - `unknown` leaves the payout unmarked for the next run.
  - **Cases:** each unexplained finding is observed.
    - For `wallet_shortfall`, `wallet_surplus` and `fee_wallet`, a case opens or updates when `opensCase(await previousReading(kind, subject, startedAt), current)`: two consecutive runs that **read** the subject, completed or partial, saw the same direction. `partial` never stops a case opening (D4).
    - The other kinds open on the first sighting, because they have no timing lag.
    - A subject with an unresolved case and no finding this run is `markCleared`, only for kinds re-checked every run: wallets and the fee wallet (only when read this run), `negative_balance`, `reserve_mismatch`, `stuck_*` and `unsupported_asset`. **`payout_mismatch` is checked once and never cleared.**
    - A cleared case whose variance comes back is updated by `openOrUpdateCase`, which resets `cleared_at`.
  - **Second witness:** for a wallet case that opens, `wallet.balances` is called once, and its answer is appended to the case events as `{ provider: amount | "unknown" }`.
  - **Logging:**
    - a critical case that opens logs `recon.case_opened` at error level, which is an alert (Task 3);
    - warn and info cases log at info;
    - fields are the serial, kind and severity only.
- `runSlot(now: Date): Date` gives the next quarter hour (`reconSlotMinutes`), Lagos time.
- **Loop:** ticks every `reconTickMs` (30 s). On each tick:
  1. if `nextRequested()` returns a run, run it with its `runId`, `trigger: "manual"` and its `requestedBy`;
  2. otherwise, if the current quarter-hour slot has passed and no run started in it, run with a new id and `trigger: "scheduled"`. Skip the slot when a run finished less than 10 minutes ago.
  - Beat `recon` after any finished run (and on idle ticks, so health sees the loop alive).
  - After each run, read `lastFinished(2)`. When both are `failed` or `partial`, log `recon.run_degraded` at error level.
- **Handler (`recon.run`, payload `{ runId, requestedBy }`):** it only calls `ReconRepo.requestRun({ id: runId, requestedBy, at })` and returns `complete`. It never runs the reconciliation itself: outbox handlers are cut off at `DEFAULTS.handlerTimeoutMs = 30_000` with a 60 s lease, and a run can take 10 minutes. A `false` from `requestRun` (one already requested) is also `complete`. "Run now" starts within one tick (up to 30 s).

- [ ] **Step 1: Write failing tests:**
  - `a matching wallet opens nothing`.
  - `a funded cash-out in flight opens no shortfall case` (Review Focus 1).
  - `a shortfall seen in two runs opens one critical case with the provider balance as evidence`.
  - `a shortfall seen once opens nothing`.
  - `a surplus opens a warn case and is never explained by in-flight items`.
  - `an unreadable wallet is unchecked, never zero, and the run is partial` (Review Focus 2; fake address ending `dead`).
  - `an unchecked wallet does not clear its open case`.
  - `a shortfall seen, then unread, then seen again opens a case` (the unread run neither advances nor resets the streak).
  - `a shortfall seen in two partial runs opens a case` (partial affects only the run status).
  - `a fee wallet difference seen once opens nothing; seen twice opens a fee_wallet case`.
  - `a variance that disappears marks the case cleared and leaves it open`.
  - `a variance that comes back resets cleared_at`.
  - `a payout_mismatch case is never marked cleared` (the next run finds nothing for the payout; `cleared_at` stays null and no `cleared` event is appended).
  - `a run left running past its deadline plus 5 minutes is marked abandoned and the next run proceeds`.
  - `the run stores ledger_total and chain_total over the checked wallets`.
  - `a negative user balance opens a critical case on the first run` (posting the negative balance with the owner in the test).
  - `a provider that says failed for a completed payout opens a payout_mismatch`.
  - `an unknown provider status leaves the payout for the next run`.
  - `a second run while one is running is busy and writes nothing`.
  - `two partial runs in a row raise recon.run_degraded`.
  - `runSlot rounds to the next quarter hour in Lagos`.
  - `the recon.run handler records a requested run and returns at once` (no `runReconciliation` call; the row is `requested`; a second delivery is `complete` and writes nothing).
  - `the loop starts a requested run on its next tick with the requested id and trigger manual`.
  - `nothing in a run posts a journal entry` (count `journal_entries` before and after a run that opens cases).
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/application --filter=@settle/worker`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline, then the forced checkpoint run. Expected: pass.
- [ ] **Step 4:** Commit `feat(recon): reconciliation every 15 minutes and on demand; cases with evidence, never a correction`.

### Task 10: Adjustments: propose, approve, reject, cancel, reverse

**Files:**
- Create: `packages/application/src/recon/adjustments.ts` (+ test, against the real database)
- Modify: `packages/application/src/recon/index.ts`

**Interfaces:**
- **Runs after Task 11** (execution order 1–9, 11, 10, 12–20). Consumes from Task 11: the `admins` table and `AdminRepo.adminById` (the approver's role is read from it), `AuditRow` with the `ops_audit` columns `admin_id`, `category`, `target`, `after`, `request_id` and `auth`, and the `settle_admin` grants on `adjustments` (`UPDATE (status, decided_by, decided_at, decision_note, entry_id)`, `USAGE` on `adjustment_serial`). Tests run the use cases through the admin uow (`settle_admin_login`).
- Consumes `AdminActor` from `contracts/src/admin.ts` (Task 5). Task 12 produces it from the session.
- Consumes from Task 8: `AdjustmentRepo.propose`/`get`/`forUpdate`/`decide` (only from `proposed`) and `setEntry(id, entryId)` (once, on an approved row); `ReconRepo.resolve`/`appendCaseEvent`; the case event kinds `adjustment_proposed`, `adjustment_posted`, `adjustment_rejected`, `adjustment_cancelled`.
- Each use case writes its own `ops_audit` row in its transaction, with `admin_id`, `request_id` and `auth` from the actor; the route layer (Task 15) writes none.
- `proposeAdjustment(deps: { uow; clock }, a: AdminActor, i: { spec: AdjustmentSpec | { template: "reverse"; of: string }; reconCaseSerial?: string; reason: string }): Promise<Outcome<{ serial: string }>>`.
  - It requires `can(a.role, "adjustments.propose")`.
  - The reason must pass `checkNote` (`required`/`too_long` → `ADMIN_REASON_REQUIRED`, `pii` → `ADMIN_REASON_PII`).
  - The amount must not exceed `adjustmentMaxUsd` (`ADJUSTMENT_TOO_LARGE`).
  - Every account the spec names must exist.
  - `reverse` needs an approved adjustment.
  - It appends `adjustment_proposed` to the linked case.
  - It audits `adjustment:propose` (category `REC`, target the serial, after `"{template} {amount}"`).
- `decideAdjustment(deps, a: AdminActor, i: { serial: string; decision: "approve" | "reject"; note: string }): Promise<Outcome<{ status: "approved" | "rejected"; entryId?: string }>>`. One transaction:
  1. `forUpdate(serial)`. It must be `proposed` (`ADJUSTMENT_NOT_PENDING`).
  2. Refuse `ADJUSTMENT_EXPIRED` when the proposal is 7 days old or more. This marks it `cancelled` (`decided_by` null, note `expired`), appends `adjustment_cancelled` to a linked case, and commits that before answering.
  3. Refuse `ADJUSTMENT_SAME_ADMIN` when `a.adminId === proposed_by`.
  4. It requires `can(role, "adjustments.approve")`, with the role **read from the database in this transaction** (`AdminRepo.adminById`), not from the session. When `needsOwner` applies, the role must be `owner` (`ADJUSTMENT_NEEDS_OWNER`).
  5. On approve:
     - build the entry (`adjustmentEntry`, or `reverseEntry` of the original for a `reverse`). If it debits any `user:{id}:available` (`debit_user`, or the reverse of `credit_user` or `suspense_to_user`), refuse `ADJUSTMENT_INSUFFICIENT` when `balance(user:available) < amount`, read under `lockCashoutProfile` (D10: no debt model);
     - `ensureAccount` the counterparts;
     - `decide(id, { status: "approved", by: a.adminId, … })`, then `ledger.post(entry)`, then `setEntry(id, entryId)`;
     - if the adjustment is linked to a case, `resolve` that case with `adjustmentId` and append `adjustment_posted`.
  6. On reject: `decide(id, { status: "rejected", … })` and append `adjustment_rejected` to a linked case.
  7. Audit `adjustment:approve` or `adjustment:reject` (category `REC`).
- `cancelAdjustment(deps, a, { serial, note })`: the maker only (anyone else is `ADMIN_FORBIDDEN`), and only while `proposed` (`ADJUSTMENT_NOT_PENDING`). It sets `cancelled` with `decided_by` = the maker (the CHECK allows it), appends `adjustment_cancelled` to a linked case and audits `adjustment:cancel` (REC).

- [ ] **Step 1: Write failing tests:**
  - `a proposed credit_user approved by another operations admin posts one balanced entry and resolves its case`.
  - `the maker cannot approve from another session` (same admin id, a different `sessionId`, gives `ADJUSTMENT_SAME_ADMIN`) (Review Focus 3).
  - `an approver demoted to Support is refused` (the session says `operations`, the database says `support`) (Review Focus 3).
  - `$100.00 needs an owner; $99.99 does not`.
  - `debit_user beyond the available balance is refused and posts nothing`.
  - `reversing a credit_user beyond the available balance is refused and posts nothing` (credit 75, the user spends 50, the reversal of 75 is `ADJUSTMENT_INSUFFICIENT`).
  - `approving twice posts once` (the second call is `ADJUSTMENT_NOT_PENDING`).
  - `an approval records entry_id through setEntry` (the row is `approved` with the posted entry's id).
  - `a reversal negates the original and needs its own approval`.
  - `a proposal older than 7 days expires` (status `cancelled`, `decided_by` null, `adjustment_cancelled` on the case).
  - `a rejection appends adjustment_rejected to the linked case`.
  - `the maker can cancel their own proposal; another admin cannot` (`ADMIN_FORBIDDEN`; the case gets `adjustment_cancelled`).
  - `a reason with an account number is refused`.
  - `every step writes its audit row in the same transaction`. Make the post throw and assert that neither the audit row nor the status change remains.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(recon): adjustments need a maker and a different checker`.

### Task 11: Persistence for admins, passkeys, sessions and the wider audit

**Files:**
- Create:
  - `packages/persistence/migrations/0037_admin.sql`
  - `packages/persistence/src/schema/admin.ts`
  - `packages/persistence/src/repos/adminRepo.ts` (+ test)
  - `packages/persistence/src/migration0037.test.ts`
- Modify:
  - `packages/persistence/src/migrate.ts`: `ADMIN_LOGIN_ROLE = "settle_admin_login"`; `migrate(url, { appPassword, adminPassword, … })` creates it like `settle_app_login` with `in role settle_admin` (same `rotatePassword` rule)
  - `packages/persistence/src/migrateCli.ts`: reads `DATABASE_ADMIN_PASSWORD`, required like `DATABASE_APP_PASSWORD`
  - `packages/persistence/src/repos/complianceRepo.ts` (`audit` takes the wider row)
  - `packages/persistence/src/schema/compliance.ts` (the drizzle `opsAudit` gains the seven columns)
  - `packages/persistence/src/schema/index.ts`, `packages/persistence/src/uow.ts` and `packages/persistence/src/index.ts` (export `schema/admin.ts`, wire `Repos.admin`, export the admin repo)
  - the test harness: `packages/persistence/src/test/config.ts` (`ADMIN_LOGIN = "settle_admin_login"`, `ADMIN_LOGIN_PASSWORD = process.env.DATABASE_ADMIN_PASSWORD ?? "settle_admin"`; note `ADMIN_URL` there already means the superuser URL), `globalSetup.ts` and `harness.ts` (pass `adminPassword`; a helper that opens a db as `settle_admin_login`), `test/index.ts` (exports)
  - `deploy/env/staging.owner.env.example` and `deploy/env/production.owner.env.example`: `DATABASE_ADMIN_PASSWORD=` (the `migrate` service reads the owner env)
  - `packages/ports/src/repos.ts` (`AdminRepo`, the **new** type `AuditRow`, `AuditCategory`, and `Repos.admin`)
  - `packages/application/src/recovery/unfreeze.ts` (`AuditActor` widened)

**Interfaces:**
- **`0037_admin.sql`:**
  - The role `settle_admin` (NOLOGIN), created as `settle_app` is (tolerating a concurrent creator), then `GRANT settle_app TO settle_admin`.
  - `settle_privileged(rel oid)` (this signature everywhere; D12):

    ```sql
    CREATE FUNCTION settle_privileged(rel oid) RETURNS boolean LANGUAGE sql STABLE
      SET search_path = pg_catalog, pg_temp AS $$
      SELECT current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = rel)
          OR pg_has_role(current_user, 'settle_admin', 'MEMBER') $$;
    ```

    `CREATE OR REPLACE` of `users_money_out_guard()`, `ops_audit_unfreeze_owner_only()` and `recovery_attempts_release_guard()` uses `settle_privileged(TG_RELID)` instead of the owner comparison. The bodies are otherwise identical.
  - **Tables:**
    - `admins`: `id`, `email` (unique, lowercased), `name`, `role` (CHECK in the four roles), `status` (`invited` \| `active` \| `disabled`), `invited_by`, `created_at`.
    - `admin_passkeys`: `id`, `admin_id`, `credential_id text UNIQUE` (base64url), `public_key bytea`, `sign_count bigint`, `transports text[]`, `attachment` (`platform` \| `cross-platform` \| null), `name`, `created_at`, `last_used_at`, `revoked_at`.
    - `admin_sessions`: `id`, `admin_id`, `token_sha256 bytea UNIQUE`, `passkey_id`, `created_at`, `expires_at`, `last_seen_at`, `sudo_at`, `revoked_at`, `user_agent`.
    - `admin_invites`: `token_sha256`, `admin_id`, `expires_at`, `used_at`.
    - `webauthn_challenges`: `id`, `purpose` (`signin` \| `join` \| `sudo` \| `add_passkey`), `challenge`, `admin_id NULL`, `expires_at`, `used_at`.
    - `admin_notes`: append-only; `id`, `user_id`, `admin_id`, `text` (at most 500 characters), `created_at`.
  - **`ops_audit` gains:** `admin_id uuid NULL`, `category text NULL CHECK (category IN ('USR','REC','FEE','FLG','TEAM','CASE','PII'))`, `target text NULL`, `before text NULL`, `after text NULL`, `request_id text NULL`, `auth text NULL`.
  - **Grants** (every privilege an admin write needs; what `settle_app` already holds comes through membership):
    - to `settle_admin`:
      - `INSERT` on `config_versions`;
      - all DML on the admin tables except `UPDATE`/`DELETE` on `admin_notes`;
      - `SELECT, INSERT, UPDATE (status, decided_by, decided_at, decision_note, entry_id)` on `adjustments`, and `USAGE` on the sequence `adjustment_serial`;
      - `UPDATE (status, escalated_by, escalated_at, resolved_by, resolved_at, resolution_note, adjustment_id)` on `recon_cases` (`recon_case_serial` `USAGE` and the case-event `INSERT` come from `settle_app`, 0036);
      - `UPDATE (released_at)` on `recovery_attempts` (0031 grants it to no one but the owner; `settle_privileged` gets past the trigger, but the column privilege is a separate gate);
      - `USAGE` on any sequence behind a default in the admin tables (none if every id is a `uuid` default).
    - nothing on the admin tables to `settle_app`.
- **`AuditRow`** (a new named type; `ComplianceRepo.audit` took an inline object until now): `{ at; actor; action; subjectId; note: string | null; adminId?; category?: AuditCategory; target?; before?; after?; requestId?; auth? }`, with `AuditCategory = "USR" | "REC" | "FEE" | "FLG" | "TEAM" | "CASE" | "PII"`. The CLI keeps passing the old fields.
- **`AuditActor`** (in `recovery/unfreeze.ts`) widens to `{ actor: string; adminId?: string; requestId?: string; auth?: string; category?: AuditCategory }`, spread into every audit row the unfreeze and confirm-contacts code writes.
- **`AdminRepo`:**
  - `adminById(id)` and `adminByEmail(email)`;
  - `insertAdmin`;
  - `setRole(id, role)` and `setStatus(id, status)`;
  - `activeOwners(): Promise<number>`;
  - `listAdmins()`;
  - `insertPasskey`;
  - `passkeyByCredential(credentialId)`;
  - `passkeysOf(adminId)`;
  - `touchPasskey(id, signCount, at)`;
  - `revokePasskey(id, at): Promise<boolean>`;
  - `livePasskeyCount(adminId)`;
  - `insertSession`;
  - `sessionByToken(sha, now, idleMs)`: it returns only a session that is unrevoked, unexpired (`expires_at`, the 12 h absolute limit) and idle for less than `idleMs`, and touches `last_seen_at`. The caller passes `ADMIN_SESSION.idleMs` (Task 12), so the idle rule lives in one place;
  - `setSudo(sessionId, at)`;
  - `revokeSession(id, at)` and `revokeSessionsOf(adminId, at)`;
  - `insertInvite`;
  - `inviteByToken(sha, now)`;
  - `useInvite(sha, at): Promise<boolean>`;
  - `insertChallenge`;
  - `takeChallenge(id, purpose, now): Promise<{ challenge; adminId } | null>`: single-use;
  - `insertNote`;
  - `notesOf(userId)`.

- [ ] **Step 1: Write failing tests:**
  - `the admin login can unfreeze and audit an unfreeze; the app login still cannot`.
  - `the admin login can insert a config version; the app login cannot`.
  - `the app login cannot read admin tables`.
  - `ops_audit takes the new columns and CLI rows without them`.
  - `the admin login can release a held recovery; the app login cannot` (`UPDATE (released_at)` on `recovery_attempts`).
  - `every admin write path's statements run as settle_admin_login`. A table-driven test that opens a db as `settle_admin_login` and runs, in a rolled-back transaction each, the statements of every admin write: insert a `config_versions` row; propose (insert, taking an `ADJ-` serial), approve (update status and decided columns), post an approved adjustment's journal entry and `setEntry`; resolve and escalate a recon case and append its event; freeze and unfreeze a user and write the `unfreeze` audit row; release a held recovery; end a held recovery (`step`); restore contacts, revoke sessions and mark changes undone (confirm contacts); delete `rate_events` (unlock codes); enqueue an outbox row (reprovision); insert an admin note; close a compliance case and decide an identity check; insert and update every admin table. None may raise `42501`.
  - `an idle session is not found after idleMs` (with `idleMs = 1_800_000`: found at 29 minutes idle, gone at 30).
  - `a challenge is used once`.
  - `admin notes are append-only`.
  - `migrate creates settle_admin_login with its password`.
  - `the three owner guards use settle_privileged(TG_RELID)` (an admin-login update passes each; an app-login update is still refused).
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/persistence`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(persistence): admin identities, passkeys and sessions under their own database role`.

### Task 12: Admin authentication and team rules

**Files:**
- Create:
  - `packages/adapter-webauthn/` (`package.json`, `src/index.ts`, `src/verifier.ts`, and `src/verifier.test.ts` with recorded registration and assertion fixtures)
  - `packages/fakes/src/fakePasskeys.ts` and `packages/fakes/src/conformance/passkeys.ts`
  - `packages/application/src/admin/auth.ts` (+ test)
  - `packages/application/src/admin/team.ts` (+ test)
  - `packages/application/src/admin/index.ts`
- Modify: `packages/ports/src/providers.ts` (`PasskeyVerifier`), `packages/application/src/index.ts`, `tsconfig.depcruise.json` (if packages are listed there), `.dependency-cruiser.cjs` (a rule `webauthn-in-adapter-only`: `@simplewebauthn/server` and `@simplewebauthn/browser` may be imported only from `packages/adapter-webauthn` and `apps/web` respectively) and `tools/depcruise.test.ts` (a fixture import from `packages/application` is refused)

**Interfaces:**
- **`PasskeyVerifier`** (its doc comment records the one exception to "every port call returns `Outcome`": the two `*Options` calls are local crypto and cannot be `unknown`, so they return plain promises):
  - `registrationOptions(i: { rpId; rpName: "Settle Admin"; user: { id; name; displayName }; exclude: string[] }): Promise<{ options: unknown; challenge: string }>`
  - `verifyRegistration(i: { response: unknown; challenge; origin; rpId }): Promise<Outcome<{ credentialId: string; publicKey: Uint8Array; signCount: number; transports: string[]; attachment: "platform" | "cross-platform" | null }>>`
  - `authenticationOptions(i: { rpId; allow?: string[] }): Promise<{ options: unknown; challenge: string }>`
  - `verifyAuthentication(i: { response: unknown; challenge; origin; rpId; credential: { id; publicKey; signCount } }): Promise<Outcome<{ signCount: number; userHandle: string | null }>>`
  - `userVerification` is always `"required"`. A response without the UV flag is `rejected("UV_REQUIRED")`.
  - This is local crypto, not a provider, so the real adapter is used in every mode. The fake (`createFakePasskeys`) is for unit tests only. Its responses are `{ fake: credentialId, counter, uv }`.
- **`auth.ts`:**
  - `ADMIN_SESSION = { absoluteMs: 43_200_000, idleMs: 1_800_000, sudoMs: 300_000, challengeMs: 300_000, inviteMs: 172_800_000 }`.
  - `startSignIn(deps): Promise<{ challengeId; options }>`.
  - `finishSignIn(deps, i: { challengeId; response; userAgent }): Promise<Outcome<{ token: string; admin: AdminMe }>>`.
    - Any failure is `rejected("ADMIN_SIGNIN_FAILED")`. A disabled admin, an unknown credential and a revoked passkey all give the same answer.
    - A counter that is non-zero and does not increase is refused and logs `admin.passkey_counter_regressed` (D14).
    - The new session's `sudo_at` is the sign-in time.
  - `resolveAdmin(deps, token, now): Promise<(Omit<AdminActor, "requestId"> & { sudoUntil: Date }) | null>`. It calls `AdminRepo.sessionByToken(sha, now, ADMIN_SESSION.idleMs)`. The role and status are read on every request, so a disabled admin's sessions die at once. Task 13's middleware adds `requestId`.
  - The auth ceremonies (sign-in, sudo, join, adding a passkey) take no reason; `revokePasskey` and every `team.ts` call do.
  - `startSudo`/`finishSudo(deps, a, i)` set `sudo_at`.
  - `signOut`.
  - `startJoin(deps, token): Promise<Outcome<{ name; role; inviter; challengeId; options }>>`.
  - `finishJoin(deps, { token, challengeId, response, userAgent })`: one transaction that stores the passkey, marks the admin `active`, uses the invite and returns a session token.
  - `startAddPasskey`/`finishAddPasskey` (sudo).
  - `revokePasskey(deps, a, { passkeyId, reason })` (sudo). It refuses `ADMIN_LAST_PASSKEY` when it is the admin's last live passkey.
- **`team.ts`** (all need `team.manage` and sudo, except where noted):
  - `invite(deps: { uow; clock; random; notifier: Notifier; adminOrigin }, a, { email, name, role, reason }): Promise<Outcome<{ adminId: string; sent: true } | { adminId: string; sent: false; link: string }>>`:
    - in one transaction: creates `admins` with status `invited`, stores the invite token (32 random bytes, base64url) **only as sha256**, and audits `admin:invite` (TEAM);
    - after commit, sends the email **directly** through `notifier.send({ channel: "email", to: email, template: "admin_invite", data: { inviter, role, link } })` with link `{adminOrigin}/admin/join?t={token}`. Never through the outbox (the worker has no admin-table access, and the token must not sit in `outbox.payload`);
    - when the send is `rejected` or `unknown`, it answers `sent: false` with the link, which the console shows to the inviter once. The raw token is never stored or logged.
  - `changeRole(deps, a, { adminId, role, reason })`.
  - `disable(deps, a, { adminId, reason })`: revokes their sessions.
  - Changing the role of, or disabling, the last active Owner is refused with `ADMIN_LAST_OWNER`, checked under a `FOR UPDATE` of every active Owner row.
  - An admin cannot change their own role (`ADMIN_FORBIDDEN`).
  - Every call audits with category `TEAM` in its own transaction (the use case writes the row; routes do not).
- `inviteFromCli(deps, { email, name, role, actor: string, note })` returns the join link without sending email (D29).

- [ ] **Step 1: Write failing tests:**
  - Adapter, against the recorded fixtures: `a recorded registration verifies` and `an assertion without user verification is rejected`.
  - `sign-in with a known passkey makes a session with sudo now`.
  - `an unknown credential, a revoked passkey and a disabled admin all answer ADMIN_SIGNIN_FAILED`.
  - `a counter that goes backwards is refused and alerts`.
  - `a challenge cannot be replayed`.
  - `an invite joins once and expires after 48 hours`.
  - `an invite emails the link through the notifier and stores only the token hash` (no outbox row; `admin_invites` holds the sha256, never the token).
  - `an invite whose email is rejected or unknown returns the link once for the inviter` (`sent: false` with the link; the admin row and the audit row still commit).
  - `an admin cannot change their own role` (`ADMIN_FORBIDDEN`).
  - `a session idle 30 minutes is gone; one at 12 hours is gone`.
  - `sudo lapses after 5 minutes`.
  - `the last active owner cannot be demoted or disabled` (Review Focus 5).
  - `an admin's last passkey cannot be revoked` (Review Focus 5).
  - `two owners demoting each other at once leaves one owner` (concurrent).
  - `disabling an admin ends their sessions at the next request`.
  - Conformance: `passkeys conformance` against the fake.
  - depcruise: `@simplewebauthn/server imported outside adapter-webauthn is refused`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(admin): passkey sign-in, invites, sudo and team rules`.

### Task 13: The admin service: app, middleware, auth routes, bootstrap and deployment

**Files:**
- Create:
  - `apps/api/src/admin/app.ts`, `compose.ts`, `main.ts` and `types.ts`
  - `apps/api/src/admin/middleware/adminSession.ts` (`requireAdmin`, `requirePerm`, `requireSudo`, `adminOrigin`) and `apps/api/src/admin/middleware/audit.ts` (`reasonOf`, `auditOf`)
  - `apps/api/src/admin/routes/auth.ts`
  - `apps/api/src/admin/admin.test.ts`
  - `tools/ops/src/admin-invite-cli.ts`
- Modify:
  - `packages/config/src/env.ts` (+ its test):
    - `loadAdminEnv()` is **its own schema**, not an extension of `loadEnv` (which requires `DATABASE_APP_URL`). It shares the sub-schemas (PII keys, notifier/email, Sentry, `SETTLE_ENV`) and has `DATABASE_ADMIN_URL`, `ADMIN_ORIGIN`, `ADMIN_RP_ID`, `ADMIN_API_PORT` (default 4001); the PII keys are required in staging and production. It **refuses any `DATABASE_APP_URL`** present in the environment.
    - `loadEnv()` (the customer api and worker) refuses any `DATABASE_ADMIN_URL` present, so the admin credentials cannot be put on the wrong container.
  - `apps/api/package.json`
  - `deploy/Caddyfile` (below)
  - `deploy/caddy/compose.yml`: the caddy service env gains `PROD_ADMIN_HOST: ${PROD_ADMIN_HOST:?set PROD_ADMIN_HOST in deploy/.env}` and `STAGING_ADMIN_HOST: ${STAGING_ADMIN_HOST:?set STAGING_ADMIN_HOST in deploy/.env}`
  - `deploy/compose.yml`, `deploy/compose.production.yml`, `deploy/compose.staging.yml`, `deploy/compose.local.yml`: the `admin-api` service (`mem_limit: 192m`), with `env_file: [env/{env}.admin.env]`
  - Create `deploy/env/staging.admin.env.example` and `deploy/env/production.admin.env.example` (`DATABASE_ADMIN_URL`, `ADMIN_ORIGIN`, `ADMIN_RP_ID`, the PII keys, email and Sentry keys; **no** `DATABASE_APP_URL`). api and worker keep sharing `env/{env}.env`, which holds `DATABASE_APP_URL` and must never be given to `admin-api`.
  - `tools/deploy.test.ts`: `admin-api` in the memory-limit map (`192m`), its env-file rule (only `env/{env}.admin.env`), the Caddy assertions below, and the new `deploy/.env` keys in the caddy compose
  - `apps/web/next.config.ts`: the `/api/admin/v1/:path*` rewrite to `ADMIN_API_ORIGIN`, placed **before** the existing `/api/v1` rewrite
  - root `package.json`: `ops:admin:invite`
  - `tools/ops/src/cli.ts` (`runAdminInvite`)

**Interfaces:**
- **`createAdminApp(deps: AdminDeps): Hono`.** The routes are under `/v1`, plus `/healthz`. It reuses `handleError`, `handleNotFound` and `requestLog`. Body limit 64 KB. No CORS: it is same-origin only.
- **`requireAdmin`:**
  - reads `__Host-settle_admin` and calls `resolveAdmin` (Task 12; it returns `Omit<AdminActor, "requestId"> & { sudoUntil }`);
  - a missing or dead session gives `ADMIN_SESSION_EXPIRED`;
  - sets `c.var.admin: AdminActor` by adding `requestId` = `crypto.randomUUID()` to the resolved actor;
  - on POST, PATCH and DELETE it also requires `x-settle-admin: 1` and `Origin === ADMIN_ORIGIN` (`ADMIN_FORBIDDEN`).
- **`requirePerm(p)`:** `ADMIN_FORBIDDEN` with `detail.permission`.
- **`requireSudo`:** `ADMIN_SUDO_REQUIRED` when `now > sudoUntil`.
- **`reasonOf(body)`:** `checkNote(body.reason)`, which returns a code (Task 4), mapped to the console's own copy, never the CLI's "--note" texts:
  - `required` → `ADMIN_REASON_REQUIRED`, message "Add a reason. Every change in the console says why.";
  - `too_long` → `ADMIN_REASON_REQUIRED` with `detail.max: 500`, message "Keep the reason under 500 characters.";
  - `pii` → `ADMIN_REASON_PII` with `detail.kind`, message "Name things by id: a reason can't hold an ID, account or phone number, a date or an email."
- **`auditOf(c)`:** only builds the `AuditActor`/audit extras (`actor: "admin:{adminId}"`, `adminId`, `requestId`, `auth`) from `c.var.admin`. It writes nothing: application use cases write the audit row in the change's transaction (D17).
- **Auth routes:**
  - `POST /v1/auth/options` and `POST /v1/auth/verify`: these set the cookie `__Host-settle_admin` (HttpOnly, Secure, SameSite=Strict, Path=/, Max-Age 43 200) and are rate-limited per IP to 20 per 15 minutes on bucket `route:admin_signin:ip:{ip}`;
  - `POST /v1/auth/signout`;
  - `GET /v1/me` returns `AdminMe = { id; name; email; role; permissions: AdminPermission[]; sudoUntil: string }` (the type is in `contracts/src/admin.ts`, Task 5);
  - `POST /v1/sudo/options`, `POST /v1/sudo/verify`;
  - `GET /v1/join/:token`, `POST /v1/join/options`, `POST /v1/join/verify`.
- **Compose:** `PasskeyVerifier` comes from `adapter-webauthn` with `rpId = ADMIN_RP_ID` and `origin = ADMIN_ORIGIN`. The database is `DATABASE_ADMIN_URL`. The notifier is the same email routing as the api; Task 12's `invite` sends through it directly. Logging is `loggerFromEnv("admin", …)`, which wraps it in `alertingLogger` (Task 3).
- **Deployment:**
  - a service `admin-api-{env}`, using the api image with `command: node dist/admin/main.js`, `mem_limit: 192m`;
  - its env file is `env/{env}.admin.env`, with `DATABASE_ADMIN_URL` and never `DATABASE_APP_URL`;
  - Caddy (written with explicit `handle` blocks, because Caddy's directive order runs `redir` before `handle` and a top-level `respond` after it; never a top-level `redir` or `respond`). The admin host blocks, one per env:

    ```
    {$PROD_ADMIN_HOST} {
    	import site
    	handle_path /api/admin/* {
    		reverse_proxy admin-api-production:4001
    	}
    	@console path /admin* /_next/*
    	handle @console {
    		reverse_proxy web-production:3000
    	}
    	handle {
    		redir /admin
    	}
    }
    ```

    and the same for `{$STAGING_ADMIN_HOST}` with `admin-api-staging` and `web-staging`. `import site` keeps the 1 MB body limit and the headers.
  - the main host blocks gain, **before** their existing `handle_path /api/*` and `handle`:

    ```
    	handle /admin* {
    		respond 404
    	}
    	handle /api/admin/* {
    		respond 404
    	}
    ```

  - The repo has no `caddy validate` step, so `tools/deploy.test.ts` asserts the structure (each admin host has `handle_path /api/admin/*`, a `handle @console`, and a final `handle { redir /admin }`; each main host has both 404 `handle` blocks before `handle_path /api/*`; no top-level `respond` or `redir`), and the runbook check (Task 20) runs `caddy adapt --config deploy/Caddyfile` in the `caddy:2.10.2` image and reads the route order.
- **`pnpm ops:admin:invite <email> --name <name> --role <role> --note <text> --yes`** uses the owner connection and `inviteFromCli`. It prints `join link (48 hours, once): {ADMIN_ORIGIN}/admin/join?t=…` and audits `admin:invite` (category `TEAM`).

- [ ] **Step 1: Write failing tests** (`admin.test.ts` uses the fake verifier):
  - `sign-in sets a host-only strict cookie`.
  - `a POST without x-settle-admin or with a foreign Origin is ADMIN_FORBIDDEN`.
  - `a read-only admin is forbidden a write with detail.permission`.
  - `a write past the sudo window is ADMIN_SUDO_REQUIRED and changes nothing`.
  - `a reason with a phone number is ADMIN_REASON_PII` (and its message never mentions `--note`).
  - `a missing reason and a 501-character reason are ADMIN_REASON_REQUIRED`.
  - `the customer app has no /v1/auth/options and the admin app has no customer routes` (build both apps; `POST /v1/auth/options` on the customer app and `GET /v1/links` on the admin app give 404).
  - `the admin env refuses any DATABASE_APP_URL` (`loadAdminEnv` with both URLs set throws).
  - `the customer api env schema has no admin database key` (`loadEnv` with `DATABASE_ADMIN_URL` set throws).
  - `ops:admin:invite prints a join link once and audits it`.
  - `tools/deploy.test.ts`: `admin-api has a 192m memory limit and only the admin env file`; `the admin hosts proxy /api/admin to admin-api, serve /admin and /_next from web, and redirect the rest inside handle blocks`; `the main hosts answer 404 for /admin and /api/admin before any other handle`; `the caddy compose requires PROD_ADMIN_HOST and STAGING_ADMIN_HOST`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(admin): the admin service, its sessions and passkey routes, and the first-owner invite`.

### Task 14: Admin reads

**Files:**
- Create:
  - `packages/persistence/src/repos/consoleRepo.ts` (+ test)
  - `packages/application/src/admin/reads.ts` (+ test)
  - `apps/api/src/admin/routes/reads.ts` (+ test)
- Modify: `packages/ports/src/repos.ts` (`ConsoleRepo`, `Repos.console`), `packages/persistence/src/uow.ts` (wire `Repos.console`), `packages/application/src/admin/index.ts` (export the reads), `apps/api/src/admin/app.ts`

**Interfaces** (every route needs `view`; `/audit` needs `audit.read`):
- Every view type (Task 5) carries `actions: AdminPermission[]`: the permissions the viewing admin holds that apply to that view, computed with `can(a.role, …)`. The web shows a button only when its permission is in `actions`.
- A read that writes an audit row (`case:read`, below) runs in the admin uow's write transaction, not a read-only one.
- **`GET /v1/overview`:** `OverviewView = { users: { total; today }; moneyInToday; cashedOutToday; feesToday; assetConversion: string /* the settle:asset_conversion balance, spec §15.4's monitored metric */; held: { ledger; chain; asOf; runLabel; walletsUnchecked } | null; recon: { critical; warn; info; oldest: Record<severity, string | null> }; loops: Array<{ name; ok; lastAt }>; attention: Array<{ kind: "stuck_payout" | "failed_refund_pending" | "dead_letter" | "adjustment_waiting"; ref; userName; amount; since }>; actions }`.
  - "Today" starts at `lagosDayStart`.
  - `held` comes from `ReconRepo.lastHeld()` (Task 8): the latest completed or partial run's `ledger_total` and `chain_total`, both over the wallets that run checked, with its label, finish time and unchecked count. It is null before the first run. (Observations alone cannot give it: they are stored only for unexplained subjects.)
- **`GET /v1/search?q=`:**
  - users by username or display-name prefix;
  - an exact email or phone, which returns the user only and never echoes the contact;
  - receipts, payouts and transfers by serial; payouts also by id (the offramp reference is the payout id; `payouts` has no `provider_ref` column);
  - transfers by `provider_ref` (only `transfers` has that column);
  - deposits by tx hash.
  - At most 10 results of each type.
- **`GET /v1/users?q=&status=active|frozen&cursor=`:** returns `AdminUserRow = { username; name; status: "active" | "frozen"; tier; balance; joinedAt }`. The balance is available plus reserved. 50 per page.
- **`GET /v1/users/:username`:** returns `AdminUserDetail`, which holds:
  - the profile: username, name, tier, joined, status, `walletStatus`, frozen at and money-out lock;
  - balance rows: received, transfers in and out, cash-outs, fees, refunds and adjustments, each summed by journal kind;
  - activity: the last 20 journal lines;
  - contacts: `{ kind; masked }[]`;
  - bank accounts: `{ id; bankCode; accountName; masked: "···1234"; verified }[]`;
  - wallet addresses;
  - sessions: `{ device; startedAt; expiresAt; revoked }`;
  - `codeLockout: boolean`;
  - notes;
  - identity: `{ tier; ninVerified; bvnVerified; addressOnFile }`, with no numbers;
  - open compliance cases and open recon cases.
- **`GET /v1/journal?kind=&from=&to=&cursor=`:** returns `JournalRow = { entryId; at; kind; label; amount; legs: { debits: string[]; credits: string[] }; serial: string | null; userName: string | null; providerRef: string | null }`, newest first. `legs` lists **every** account the entry posts to (a `payout_complete` or `transfer_complete` has 3–5 postings). `providerRef` is `transfers.provider_ref` for a transfer entry and null otherwise.
  - The design's type tabs map to kinds: deposit, cashout (`payout_*`), transfer (`transfer_*`), refund (`payout_release` or `transfer_release` after a failure), fee (`network_cost` and the fee legs), adjustment.
- **`GET /v1/journal/:entryId`:** returns `JournalEntryView = { ...JournalRow; postings: Array<{ accountKey; debit; credit }>; cause; timeline: Array<{ at; label; detail }> }`. The timeline comes from `payout_events` or `transfer_events` and the deposit and receipt rows.
- **Recon:**
  - `GET /v1/recon/runs` returns the last 48 runs;
  - `GET /v1/recon/cases?status=&severity=`;
  - `GET /v1/recon/cases/:serial` returns `ReconCaseView` with its events;
  - `GET /v1/adjustments?status=` returns `AdjustmentView = { serial; template; amount; legs: { debits: string[]; credits: string[] }; userName; caseSerial; reason; proposedBy; proposedAt; status; decidedBy; decidedAt; note; needsOwner: boolean; mine: boolean; actions }`.
- **Compliance cases:**
  - `GET /v1/cases?status=`;
  - `GET /v1/cases/:id` returns `ComplianceCaseView`: case facts; for `not_me` cases, `chainLines` (masked) and the held recoveries; for document checks, the `documentEvidence` lines (as in the CLI).
  - A case read that opens contact changes or evidence audits `case:read` (category `CASE`), as the CLI's reads do.
- **Audit:** `GET /v1/audit?q=&by=&category=&cursor=` returns `AuditRowView = { id; at; who: { name; role } | { cli: string }; action; target; before; after; reason; requestId; auth }`, 50 per page.
- **Team:** `GET /v1/team` and `GET /v1/passkeys` (own).
- **Config:** `GET /v1/config` returns, for each editable key, its value, version, `effectiveFrom` and scheduled `{ value; at; version } | null`. `GET /v1/config/:kind/history` returns each version's value diff, actor and reason.

- [ ] **Step 1: Write failing tests:**
  - `the user detail never carries a full contact, account number, BVN or NIN` (serialise the response and search it for the seeded values).
  - `search by an exact email finds the user without echoing it`.
  - `a journal entry's postings balance and its legs name the accounts`.
  - `a payout_complete row lists every account it posts to` (all debits and credits, not just the first pair).
  - `search finds a payout by serial or id`.
  - `the overview counts today's money in by Lagos day`.
  - `held is null before the first run`.
  - `held shows the last run's ledger and chain totals` (seed a finished run with `ledger_total` and `chain_total`).
  - `a not_me case read audits case:read`.
  - `the audit log shows CLI rows as cli actors`.
  - `read-only can read everything but the audit filter by person still works`.
  - `support sees the cases list but no decide action in the view's actions` (`actions` holds no `cases.decide`; an operations admin's does).
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(admin): console reads with masked personal data`.

### Task 15: Admin writes: users, reconciliation, adjustments, cases and team

**Files:**
- Create:
  - `packages/application/src/admin/userActions.ts` (+ test)
  - `apps/api/src/admin/routes/users.ts`, `recon.ts`, `cases.ts` and `team.ts` (+ tests)
- Modify:
  - `packages/persistence/src/repos/adminRepo.ts` (+ `unlockCodes`) and `packages/ports/src/repos.ts` (`AdminRepo.unlockCodes`)
  - `packages/application/src/admin/index.ts` (export `userActions`)
  - `apps/api/src/admin/app.ts` (mount the four route files)

**Interfaces** (each route: permission, sudo per D15, reason via `reasonOf`, and the audit category given):
- **Who writes the audit:** the application function in "Calls" writes every audit row in the change's transaction (`userActions.ts` for the user, recon-run, case and note actions; Tasks 4, 10 and 12 for theirs). Routes only build the actor with `auditOf` and never write a row themselves.
- Refusal codes: unfreeze of a user who is not frozen → `NOT_FROZEN`; confirm-contacts `not_frozen` → `NOT_FROZEN`, `not_in_chain` → `VALIDATION`, `contact_taken` → `CONTACT_IN_USE` (the existing code; there is no `CONTACT_TAKEN`); reprovision on a ready wallet → `CONFLICT`.

| Route | Permission | Calls | Audit rows written (category) |
|---|---|---|---|
| `POST /v1/users/:u/freeze` | `users.freeze` | `setFrozen(now)` | 1: `freeze` (USR) |
| `POST /v1/users/:u/unfreeze` `{reason, release?: string[]}` | `users.unfreeze` | `unfreezeUser`; a refusal is `UNFREEZE_REFUSED` with `detail.lines` joined by `\n`; a user who is not frozen is `NOT_FROZEN` | done: 1 `unfreeze` + 1 `unfreeze:release-recovery` per released attempt (USR); refused with changes opened: 1 `unfreeze:read-contacts` |
| `POST /v1/users/:u/confirm-contacts` `{reason, keep: {snapshotOf} \| "current"}` | `contacts.confirm` | `confirmContacts` | **2**: `contacts:confirm`, then `unfreeze` (USR) |
| `POST /v1/users/:u/unlock-codes` | `codes.unlock` | `AdminRepo.unlockCodes(userId)`: deletes `rate_events` in `code:contact:{kind}:{value}` for each contact and `stepup:user:{id}` | 1: `codes:unlock` (USR) |
| `POST /v1/users/:u/reprovision` | `wallet.reprovision` | refuses `CONFLICT` when `walletStatus = ready`; else `outbox.enqueue({ topic: "wallet.provision", key: "wallet.provision:{userId}:{requestId}" })` | 1: `wallet:reprovision` (USR) |
| `POST /v1/users/:u/notes` `{text}` | `notes.add` (no sudo) | `insertNote`; the text passes `checkNote` | 1: `note:add` (USR) |
| `POST /v1/users/:u/reveal` `{field: "email" \| "phone" \| "bank:{id}", reason}` | `pii.reveal` | audit **first**, then answer `{ value }`; 20 per admin per hour (`route:admin_reveal:{adminId}`) | 1: `pii:reveal:{field}` (PII) |
| `POST /v1/recon/run` `{reason}` | `recon.resolve` | `RECON_RUNNING` when `ReconRepo.activeRun()` finds a `requested` or `running` run; else enqueues `recon.run` with payload `{ runId: <new uuid>, requestedBy: adminId }` and answers `{ runId }`. The worker's handler only records the `requested` row; the recon loop starts it within 30 s (Task 9) | 1: `recon:run` (REC) |
| `POST /v1/recon/cases/:serial/resolve` | `recon.resolve` | `resolve` | 1: `recon:resolve` (REC) |
| `POST /v1/recon/cases/:serial/escalate` | `recon.escalate` (no sudo) | `escalate`; logs `recon.case_escalated` at **error** level only when the case is critical (an alert, Task 3's `ALERT_EVENTS`), otherwise at info | 1: `recon:escalate` (REC) |
| `POST /v1/adjustments`, `/:serial/approve`, `/:serial/reject`, `/:serial/cancel` | `adjustments.propose` (propose, cancel), `adjustments.approve` (approve, reject) | Task 10 | 1 each: `adjustment:propose`, `adjustment:approve`, `adjustment:reject`, `adjustment:cancel` (REC) |
| `POST /v1/cases/:id/close` | `cases.decide` | refuses `not_me` as the CLI does | 1: `case:close` (CASE) |
| `POST /v1/cases/:id/decide` `{checkId, decision, reason}` | `cases.decide` | `settleCheck` | 1: `kyc:decide` (CASE) |
| `POST /v1/recoveries/:attemptId/release` | `cases.decide` | `releaseRecovery` | 1: `recovery:release` (CASE) |
| `POST /v1/team/invites`, `PATCH /v1/team/:id`, `POST /v1/team/:id/disable` | `team.manage` | Task 12 (`invite` answers `{ sent: true }` or `{ sent: false, link }`) | 1 each: `admin:invite`, `admin:role`, `admin:disable` (TEAM) |
| `POST /v1/passkeys/options`, `/verify`, `DELETE /v1/passkeys/:id` | `passkeys.own` | Task 12 (adding a passkey takes no reason; revoking does) | 1 each: `passkey:add`, `passkey:revoke` (TEAM) |

- `actorOf(a: AdminActor): string` gives `admin:{adminId}`, and the audit row also gets `admin_id`, `request_id` and `auth` (the passkey kind of the session).

- [ ] **Step 1: Write failing tests:**
  - `freeze stops a confirm and still lets the user sign in` (customer api, against the same database).
  - `unfreeze through the console runs the chain check and refuses a live chain with its lines`.
  - `only an owner may confirm contacts`.
  - `reveal writes its audit row before answering, and a failed audit reveals nothing`.
  - `the 21st reveal in an hour is RATE_LIMITED`.
  - `unlock-codes lets a locked-out contact request a code at once`.
  - `reprovision on a ready wallet is refused` (`CONFLICT`).
  - `run now while a run is running or requested is RECON_RUNNING`.
  - `run now enqueues recon.run and answers its runId`.
  - `escalating a critical case logs recon.case_escalated at error level; a warn case logs it at info`.
  - `support can escalate but not resolve`.
  - `case close refuses a not_me case`.
  - `confirm contacts with a snapshot contact now taken is CONTACT_IN_USE`.
  - `every write route writes exactly the audit rows in the table, each with admin_id and request_id`. A table-driven test over the route list asserting the exact count and actions per route: confirm-contacts writes 2 (`contacts:confirm`, `unfreeze`); unfreeze with two `release` ids writes 3 (`unfreeze`, 2 × `unfreeze:release-recovery`); every other route writes 1. A refused write writes none (except the unfreeze read audit).
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(admin): user, reconciliation, case and team actions, each audited`.

### Task 16: Fees, limits and flags from the console

**Files:**
- Create: `packages/application/src/config/setConfig.ts` (+ test), `apps/api/src/admin/routes/config.ts` (+ test)
- Modify:
  - `packages/application/src/config/index.ts`
  - `packages/ports/src/repos.ts` and `packages/persistence/src/repos/configRepo.ts` (`history`, `pendingScheduled`)
  - `tools/config/src/cli.ts` (`runSet` calls `setConfig`, through a unit of work built from the CLI's own owner `db` with the persistence uow factory; its tests stay green) and `tools/config/package.json` (adds `@settle/application`)
  - `apps/api/src/admin/app.ts` (mount `routes/config.ts`)

**Interfaces:**
- `ConfigRepo.history(kind, limit): Promise<Array<Versioned<unknown> & { effectiveFrom; actor; reason; createdAt }>>`.
- `ConfigRepo.pendingScheduled(kind, now): Promise<{ version; effectiveFrom } | null>`: the highest version with `effective_from > now` that is still the highest version of its kind.
- `setConfig(deps: { uow; clock }, i: { kind; value: unknown; effectiveFrom: Date; actor: string; reason: string; baseVersion?: number; can?: (p: AdminPermission) => boolean; kill?: boolean; audit?: Pick<AuditRow, "adminId" | "requestId" | "auth" | "category"> }): Promise<Outcome<{ version: number; before: number | null; cancelledScheduled: { version: number; effectiveFrom: Date } | null }>>`, in one transaction:
  - `CONFIG_SHAPES` parse, else `CONFIG_INVALID` with the issue paths in `detail.issues`;
  - `CONFLICT` when `baseVersion` is given and the effective version is no longer it (two admins editing different keys never silently lose one change; the console always sends it, the CLI may omit it);
  - when `can` is given (the console): every changed path must be a `CONFIG_EDITABLE` entry (or a `featureFlagsShape` key for `feature_flags`, needing `config.flags`) and pass `can(entry.perm)`, else `ADMIN_FORBIDDEN` with `detail.permission`. So `adjustmentOwnerAboveUsd` and `adjustmentMaxUsd` (perm `team.manage`) change only for an Owner. The CLI passes no `can`;
  - also when `can` is given: `CONFIG_INVALID` when a changed `CONFIG_EDITABLE` value is outside its `min`/`max` (the console bound is the narrower one, e.g. `cashoutFeeBps` 0–500 where the shape allows 1000; the CLI keeps the shape's bounds);
  - the cross-kind `limitsConflictWithRisk` check, moved from the CLI;
  - `CONFIG_UNCHANGED` when the value deep-equals the effective one;
  - `CONFIG_SCHEDULE_PENDING` when `pendingScheduled` is not null (D19) — **except when `kill` is true** (D20): then the write goes ahead effective now, and because it is the highest version it supersedes the pending one (`ConfigRepo.effective` picks the highest version), which it reports as `cancelledScheduled`;
  - `effectiveFrom` from 60 s in the past to 90 days ahead;
  - `insert`;
  - an `ops_audit` row `config:{kind}` with category `FEE` or `FLG`, `before` and `after` as the changed keys rendered with `CONFIG_EDITABLE` units (booleans as `On`/`Off`), and `target` as the key labels. When a kill cancelled a scheduled version, the same row's `after` ends with `; cancelled scheduled v{n} for {time WAT}`.
- `cancelScheduled(deps, i: { kind; actor; reason; audit? })` inserts a version whose value is the version in effect now and whose `effectiveFrom` is now. It audits `config:{kind}:cancel-scheduled`.
- **Routes:**
  - `POST /v1/config/:kind` `{ value, baseVersion, effectiveFrom: "now" | ISO, reason, confirm: "CONFIRM" }`. It needs `config.fees` (or `config.flags` for `feature_flags`), sudo, and `confirm === "CONFIRM"` (`CONFIG_CONFIRM_REQUIRED`); it passes `can` bound to the admin's role so each key's own permission is checked.
  - `POST /v1/config/:kind/cancel-scheduled`.
  - `POST /v1/flags/:key/kill` `{ on: boolean, reason }`. It needs `config.kill` and sudo, and no CONFIRM. Only for `payoutsPaused` and `sendsPaused` (any other key is `VALIDATION`). It calls `setConfig` with `kill: true`, writing a `feature_flags` version changing that one key, effective now, and answers `{ version, cancelledScheduled }`; the console says "A scheduled flag change was cancelled; set it again." when `cancelledScheduled` is not null.

- [ ] **Step 1: Write failing tests:**
  - `a change to a kind with a pending scheduled version is refused` (Review Focus 4).
  - `cancelling a scheduled change makes the current value win at the scheduled time` (`effective` at the scheduled time equals the pre-schedule value).
  - `a limit change that breaks minCashoutUsd is refused with the cross-kind message`.
  - `an unchanged value is CONFIG_UNCHANGED`.
  - `a time 91 days ahead is refused`.
  - `the kill switch writes one version changing only that key, without CONFIRM`.
  - `a kill switch set while a flag change is scheduled writes now, cancels the scheduled version and says so` (no `CONFIG_SCHEDULE_PENDING`; the answer's `cancelledScheduled.version` is the scheduled one; `effective` at the scheduled time has the kill value; the one audit row's `after` records the cancellation).
  - `operations cannot change adjustmentOwnerAboveUsd or adjustmentMaxUsd; an owner can` (`ADMIN_FORBIDDEN` with `detail.permission: "team.manage"`).
  - `a change made from a stale baseVersion is CONFLICT and writes nothing`.
  - `without confirm CONFIRM a fee change is refused and nothing is written`.
  - `config:set through setConfig still prints its line and still refuses the cross-kind conflict` (the existing CLI tests).
  - `every change audits before and after as rendered values` (`"0.80%"` to `"0.90%"`).
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline, then the forced checkpoint run. Expected: pass.
- [ ] **Step 4:** Commit `feat(admin): fees, limits and flags as new config versions, scheduled or now`.

### Task 17: Console web: shell, sign-in, overview and users

**Files:**
- Create:
  - `apps/web/app/admin/layout.tsx` and `apps/web/app/admin/admin.css` (tokens and CSS copied from `settle-admin.html`)
  - `apps/web/app/admin/signin/page.tsx`, `apps/web/app/admin/join/page.tsx`
  - `apps/web/app/admin/(console)/layout.tsx` (nav, top bar with search, role, theme)
  - `apps/web/app/admin/(console)/page.tsx` (Overview)
  - `apps/web/app/admin/(console)/users/page.tsx`, `apps/web/app/admin/(console)/users/[username]/page.tsx`
  - `apps/web/lib/admin/api.ts`, `passkey.ts`, `copy.ts` and `format.ts` (+ tests). `format.ts` reuses the existing `apps/web/lib/money.ts` for micro-USD amounts and adds only console formats (WAT times, rendered config units); it never duplicates the money formatter.
  - `apps/web/components/admin/` (`Table`, `Drawer`, `ConfirmInPlace`, `SudoLine`, `Chip`, `Sev`, `Masked`, `EmptyRow`, `ErrorBanner`)
- Modify:
  - `apps/web/middleware.ts` (matcher adds `/admin/:path*`; on `/admin` paths other than `/admin/signin` and `/admin/join`, no `__Host-settle_admin` cookie redirects to `/admin/signin`)
  - `apps/web/package.json`: `@simplewebauthn/browser` (pinned exactly) and `@settle/contracts: "workspace:*"` (for `can`, `ADMIN_PERMISSIONS`, `CONFIG_EDITABLE` and the view types; `apps/web` depends today only on `@settle/ui` and `@settle/observability`). Confirm `next build` bundles it.
  - `apps/web/playwright.config.ts`: a webServer entry that starts admin-api (`node ../api/dist/admin/main.js`), and in `setupEnv`/the servers' env: `DATABASE_ADMIN_URL` (`settle_admin_login`, password `settle_admin`), `DATABASE_ADMIN_PASSWORD`, `ADMIN_API_ORIGIN=http://localhost:4001`, `ADMIN_ORIGIN=http://localhost:3000`, `ADMIN_RP_ID=localhost`
  - `apps/web/e2e/setup.mjs`: migrate with the admin password, and the admin invite used by the specs

**Interfaces:**
- `adminApi<T>(path, init?)` fetches `/api/admin/v1{path}` with `credentials: "include"`, and `x-settle-admin: 1` on writes. It throws `ApiError` (reused).
  - On `ADMIN_SESSION_EXPIRED` it sends the browser to `/admin/signin?expired=1`.
  - On `ADMIN_SUDO_REQUIRED` the calling confirm shows `SudoLine` and retries after `finishSudo`.
  - Error copy comes from the console's own map in `copy.ts`, keyed by error code (for example `ADMIN_REASON_PII` → "Name things by id: a reason can't hold an ID, account or phone number, a date or an email."); it never shows a CLI text.
- Buttons show only when their permission is in the view's `actions` (or `AdminMe.permissions` for page-level actions).
- `passkeySignIn()`, `passkeyJoin(token)`, `passkeySudo()` and `passkeyAdd(name)` wrap `startAuthentication` and `startRegistration` from `@simplewebauthn/browser`.
- `ConfirmInPlace` follows the design's `confirmBlock`:
  - title, why, and an optional extra;
  - "Reason, saved to the audit log" (required; the empty-reason error is "Add a reason. Every change in the console says why.");
  - the button, "Cancel", and "Logged as {name}, {role}".
  - It never opens a modal.
- Copy comes from Task 1's drawing. Money uses the tabular figures and the `bigAmt` look. Times are WAT.

- [ ] **Step 1: Write failing tests:**
  - Unit: `format renders micro-USD as $1,648.50 and negative as −$12.40` (through `lib/money.ts`).
  - Unit: `console error copy never mentions --note`.
  - Unit: `a role without a permission sees no button for it`.
  - Unit: `the empty-reason error copy matches the design`.
  - e2e `apps/web/e2e/admin/signin.spec.ts`, using a Chromium virtual authenticator (`WebAuthn.addVirtualAuthenticator`, `ctap2`, `hasUserVerification: true`, `isUserVerified: true`). The setup runs `ops:admin:invite` and the test opens the join link:
    - `an invited owner joins with a passkey, signs out and signs back in`;
    - `the main host path /admin is not served` (against Caddy in the external-stack run only; skipped locally). Until January, staging (`v2-staging.settleme.cash`) sits behind V1's Caddy on the Dallas box, so this check runs there from the deploy runbook's smoke list (Task 20).
  - e2e `admin/users.spec.ts`:
    - `support reveals a phone with a reason and sees it in the audit log`;
    - `operations freezes a user and the user's cash-out confirm is refused`.
- [ ] **Step 2:** Run `pnpm --filter @settle/web test` and the two e2e specs. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline and `pnpm --filter @settle/web e2e -- admin/`. Expected: pass.
- [ ] **Step 4:** Commit `feat(web): admin console shell, passkey sign-in, overview and users`.

### Task 18: Console web: money movements, reconciliation, adjustments and cases

**Files:**
- Create:
  - `apps/web/app/admin/(console)/ledger/page.tsx` (with the entry drawer, `?entry=` deep link, and the "Adjustments waiting for approval" section)
  - `apps/web/app/admin/(console)/recon/page.tsx` (runs, open cases by severity, the case drawer, `?case=`)
  - `apps/web/app/admin/(console)/cases/page.tsx` (`?case=`)
  - `apps/web/components/admin/AdjustmentForm.tsx`, which shows the template's legs live with `adjustmentEntry` from `@settle/domain` (a pure function, safe in the browser)
- Modify:
  - `apps/web/package.json`: `@settle/domain: "workspace:*"` (depcruise has no rule against `apps/*` importing domain; Task 17 already added `@settle/contracts`). Confirm `next build` bundles it.
  - `apps/api/src/routes/testing.ts`: the fake-only route `POST /v1/_test/chain/balance`, which calls the fake chain's `setBalance` (an override on top of the balance the fake derives from its recorded transfers, Task 6), registered only where the existing test routes are
  - `packages/contracts/src/api.ts`: `TestChainBalanceBody = { chain; address; asset; amount }` (as `TestScreeningPersonBody` is)
- Test: `apps/web/e2e/admin/recon.spec.ts`, `apps/web/e2e/admin/cases.spec.ts`

**Interfaces:**
- **The adjustment form:**
  - offers only the templates valid for the case kind:
    - shortfall: `debit_user`, `holder_loss`;
    - surplus: `credit_user`, `holder_surplus`;
    - fee wallet: `fee_wallet_sweep`;
    - any other kind: none;
  - prefills the amount with the case amount (editable, never above it without a typed confirmation);
  - shows "Needs an Owner to approve." at or above the threshold from `/v1/config`.
- Journal and adjustment rows show every leg (`legs.debits` and `legs.credits`), not one pair.
- "Run now" answers at once with `{ runId }`; the run starts within 30 s (the worker's recon loop picks up the requested run), so the page polls `/v1/recon/runs` until that run finishes. While a run is requested or running, the button shows the run in progress (`RECON_RUNNING`).
- A case drawer with `cleared_at` shows the Task 1 cleared line.
- `not_me` case drawers show the chain lines verbatim. "Confirm contacts" shows only for an Owner.

- [ ] **Step 1: Write failing e2e tests.** Every funded wallet in the shared e2e database reads its derived balance from the fake chain and opens nothing; one wallet is made short through the fake-only test route `POST /v1/_test/chain/balance`. "Run now" is pressed twice, each time waiting for that run to finish (it starts within 30 s):
  - `a shortfall seen twice shows as a critical case; ops proposes debit_user; a second admin approves; the case resolves and the user's balance drops`.
  - `the maker sees no approve button on their own proposal`.
  - `an escalation by support shows on the case history`.
  - `a not_me case refused for a live chain shows the lines and an owner confirms contacts` (the audit log then shows exactly two rows for it: `contacts:confirm` and `unfreeze`).
  - `funded wallets on the fake chain open no case`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline and `pnpm --filter @settle/web e2e -- admin/`. Expected: pass.
- [ ] **Step 4:** Commit `feat(web): money movements, reconciliation, adjustments and compliance cases in the console`.

### Task 19: Console web: fees and limits, flags, audit log, team and passkeys

**Files:**
- Create:
  - `apps/web/app/admin/(console)/fees/page.tsx`
  - `apps/web/app/admin/(console)/flags/page.tsx`, `apps/web/app/admin/(console)/flags/[key]/page.tsx`
  - `apps/web/app/admin/(console)/audit/page.tsx`
  - `apps/web/app/admin/(console)/team/page.tsx`
  - `apps/web/app/admin/(console)/passkeys/page.tsx`
  - `apps/web/components/admin/ReviewConfirm.tsx` (old and new side by side, when it applies, who and why, and type CONFIRM)
- Test: `apps/web/e2e/admin/settings.spec.ts`, `apps/web/e2e/admin/team.spec.ts`

**Interfaces:**
- **The fees page:**
  - builds rows from `CONFIG_EDITABLE` and `/v1/config`, including the "Reconciliation settings" group; a row whose `perm` the admin lacks (`can(role, entry.perm)` false) is read-only, so for Operations `adjustmentOwnerAboveUsd` and `adjustmentMaxUsd` (perm `team.manage`) show "Only an Owner changes approval thresholds.";
  - every change sends the `baseVersion` it was read at; a `CONFLICT` answer reloads the row and says "This setting changed while you were editing. Check the new value and try again.";
  - the form is the design's "Schedule a change": a new value, "Now" or a date and time in WAT, a reason, and an impact line;
  - the impact line is computed from `/v1/config` alone, for example "Applies to quotes created after {when}. Quotes already shown keep {old} until they expire ({quoteTtlSeconds} s)." The design's revenue estimates are not shown: there is no volume read model;
  - review and CONFIRM;
  - "Scheduled changes" with Cancel;
  - per-key history.
- **Flags:** On/Off with a review and CONFIRM step. Kill-switch rows have their own section, with a reason and the sudo line only. A kill switch is never blocked by a scheduled flag change: when the answer's `cancelledScheduled` is not null, the confirm result reads "A scheduled flag change was cancelled; set it again."
- **Audit:** search, a person filter, area tabs (`USR`, `REC`, `FEE`, `FLG`, `TEAM`, `CASE`, `PII`) and an expandable row (Before / After / Reason / Who / Request).
- **Team:** the members table, "Invite admin" (Owner), role change and disable, each a confirm in place, and the permission matrix rendered from `ADMIN_PERMISSIONS` (all 19 rows, in its order). The invite result follows Task 1: `sent: true` shows "Invite sent to {email}. It lasts 48 hours."; `sent: false` shows the one-time join link once, with Copy, and it is gone on reload (the server never stores it).
- **Passkeys:** the admin's own list, add and revoke.

- [ ] **Step 1: Write failing e2e tests:**
  - `operations schedules a cash-out fee change, cannot schedule a second, cancels it, and the audit shows the schedule and the cancel` (exactly two rows: `config:fee_schedule` and `config:fee_schedule:cancel-scheduled`; the refused second change writes nothing).
  - `pausing payouts needs a reason but no typing and shows the console banner`. The design's kill banner: "Payouts are paused for everyone."
  - `pausing sends while a flag change is scheduled works and says the scheduled change was cancelled`.
  - `operations sees the approval thresholds read-only; an owner changes one`.
  - `support sees fees read-only with the design's no-permission note`.
  - `an owner invites an operations admin who joins with a passkey` (admin-api runs with the fake notifier in e2e, so the page says the invite was sent; the spec reads the link from the fake notifier's sent messages, `FakeNotifier.sent()`, the way the existing specs read codes). The "not sent, link shown once" path is pinned by Task 12's unit test.
  - `an admin adds a second passkey and revokes the first; revoking the last is refused`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline and the admin e2e. Expected: pass.
- [ ] **Step 4:** Commit `feat(web): fees and limits, flags, audit log, team and passkeys in the console`.

### Task 20: Composition, ADR, runbooks and roadmap

**Files:**
- Create:
  - `docs/adr/0014-reconciliation-adjustments-and-admin.md`
  - `docs/runbooks/reconciliation.md`
  - `docs/runbooks/admin.md`
- Modify:
  - `docs/runbooks/compliance.md`: §5 (unfreeze and the chain check; its hand-written SQL repair) and §6 (held recoveries) use the console or `ops:confirm-contacts` in place of the hand-written SQL repair (§4 is the BVN requirement and does not change); the `case:close`/`kyc:decide`/`unfreeze` sections name the console first and the CLI as the fallback
  - `docs/runbooks/server.md` and `docs/runbooks/deploy.md`:
    - the admin host, the `admin-api` container (`mem_limit: 192m`, added to the memory budget table beside api 512m, worker 512m, web 768m), its own env file `env/{env}.admin.env`, the new env keys (`DATABASE_ADMIN_URL`, `DATABASE_ADMIN_PASSWORD` in the owner env, `ADMIN_ORIGIN`, `ADMIN_RP_ID`) and the Sentry alert rule;
    - **host names (controller ruling, D28):** every V2 staging host reference (`server.md` near lines 25, 112, 228; `deploy.md` near lines 26, 60, 70) changes from `staging.settleme.cash` to `v2-staging.settleme.cash`; the `deploy/.env` table gains `STAGING_ADMIN_HOST=v2-staging-admin.settleme.cash` and `PROD_ADMIN_HOST=admin.settleme.cash`;
    - **Dallas note:** until January, V2 staging runs on the Dallas V1 box behind V1's Caddy. The `v2-staging-admin.settleme.cash` block (the `handle_path /api/admin/*` → admin-api, `handle @console` (`/admin*`, `/_next/*`) → web, and final `handle { redir /admin }` blocks from Task 13) is added **by hand** to V1's server Caddyfile, and V2's staging main-host block gets the two `/admin*` and `/api/admin/*` 404 `handle` blocks there too. `deploy/Caddyfile`'s staging admin block goes live when V2 moves to its own box and Caddy; the hostname stays, so staging passkeys (rpID `v2-staging-admin.settleme.cash`) survive the move;
    - the deploy smoke list gains "`https://v2-staging.settleme.cash/admin` answers 404" (the e2e check skipped locally) and the runbook check runs `caddy adapt --config deploy/Caddyfile` in the `caddy:2.10.2` image and confirms the route order
  - `docs/superpowers/plans/2026-11-16-settle-v2-roadmap.md`: row 6 **Done**, plus Phase 6 notes
  - `apps/worker/src/compose.test.ts` and `apps/api/src/admin/compose.test.ts`

**Interfaces:**
- **ADR 0014** records D1–D29 that change architecture: on-chain truth, two-run persistence (counted over runs that read the subject), no auto-fix, templates and the journal guard, the separate admin service and role, passkeys only, the one audit log, global-only flags, and the schedule-pending rule with its kill-switch exemption. It also records two accepted readings of the spec: §6's "need two approvers" is read as a maker plus one different checker (D8), and §10's per-user and percentage flag targeting is deferred (D20).
- **`reconciliation.md`:**
  - what each case kind means, and its first check (for example, for `wallet_shortfall`: look up the wallet's in-flight payouts and transfers, then the provider balance in the evidence);
  - which template fixes which kind;
  - what to do when runs go `partial` (cases still open from the wallets that were read; an unread wallet just waits);
  - a run marked `failed` with `abandoned` means the worker died mid-run; the next start already cleared it;
  - "never post an adjustment to make a case go away: the case closes when the cause is known".
- **`admin.md`:**
  - the first Owner (`ops:admin:invite`);
  - roles;
  - a lost passkey;
  - a disabled admin;
  - the last Owner lost;
  - rotating `DATABASE_ADMIN_PASSWORD`;
  - what a reveal is for;
  - an invite whose email did not go out: the inviter copies the one-time link shown once, or re-invites;
  - FOUNDER actions: DNS A records for `admin.settleme.cash` and `v2-staging-admin.settleme.cash` (D28; staging passkeys are bound to that name), the Dallas Caddy block (above), and the Sentry alert rule (D25): set by hand in Sentry, one rule "any new issue tagged `alert:true` → founder's email". The build has no Sentry access; the code only forwards `ALERT_EVENTS`.

- [ ] **Step 1: Write failing tests:**
  - `the worker composes the recon and monitors loops with the real observer and offramp in real mode`.
  - `the admin compose wires the webauthn adapter with ADMIN_RP_ID and ADMIN_ORIGIN`.
  - (The `loadEnv`/`loadAdminEnv` database-key guards are Task 13's, in `packages/config/src/env.ts`; this task does not repeat them.)
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement and write the documents. Run the forced full pipeline, all e2e and `pnpm depcruise`. Expected: pass.
- [ ] **Step 4:** Commit `docs: reconciliation and admin ADR, runbooks and roadmap`.
- [ ] **Step 5 (founder, on staging):**
  - Add the DNS record for `v2-staging-admin.settleme.cash` (D28), and add its block to V1's Caddyfile on the Dallas box (runbook).
  - Run `ops:admin:invite <email> --name <name> --role owner --note <text> --yes` for yourself, join with a passkey, and invite a second admin.
  - Run one reconciliation by hand. Confirm the Overview's "Money held, ledger against chain" matches the staging wallets.
  - Set the Sentry rule for `alert:true` (D25), by hand, following `admin.md`.

---

## Checked 2026-12-10 against p6-recon-admin 4135a92

1. **Migrations:** the highest is `0034_owner_only_release.sql`. This plan adds `0035_config_recon.sql`, `0036_recon.sql` and `0037_admin.sql`.
2. **Ledger:** `JournalKind` already has `adjustment` and `opening_balance`. `ledger_accounts_kind_check` was last replaced in `0015`. Holders are credited at payout `complete`, `sent` and `late_sent`, and at transfer `sent`; also by `network_cost` (`payout:{id}:network_fee`, posted in `payouts/fund.ts` with the `transfer` transition when the provider reports the fee, so before `complete`) and by `transfer_complete` (the actual fee). The send's reserved amount is `transfers.buffer_usd`. That is why in-flight netting (D3) counts payouts from `funding` onward, and sends only for their fee once `sent`.
3. **Config:** `ConfigRepo.effective` picks the **highest version** with `effective_from ≤ at`, which is why D19 has the schedule-pending rule. `config_versions` is insert-only for the owner today. `limitsConflictWithRisk` lives in contracts, and `tools/config` calls it inline.
4. **Flags:** `featureFlagsShape` is eight global booleans, with no targeting. The design's flag keys (`payouts.enabled` and the others) do not exist. The kill switches are `payoutsPaused` and `sendsPaused`.
5. **Audit:** `ops_audit(id, at, actor, action, subject_id, note)` is append-only for everyone (0027). `unfreeze*` rows are owner-only (0034). The CLI writes `ops-cli:{user}`, and some commands write raw SQL inserts (`id:release`, `recovery:reset-bank`), which keep working with the new nullable columns.
6. **Locks:** `lockCashoutProfile` is `FOR NO KEY UPDATE` (b2e3bf3). `lockUser` is `FOR UPDATE` and is taken by `replaceContact` and `restoreContacts` after `lockCashoutProfile` in `completeRecovery` and `notMe`. Sign-in holds `FOR SHARE` (`identityRepo.findUserIdByContact`).
7. **m6:** `tools/ops/src/cli.ts` `runUnfreeze`'s dry run audits only when `printChain` returns true (the chain is non-empty), but `chainOf` has already opened every change through `contactChangesOf`.
8. **Alerting:** `createLogger` sends to the reporter only when an `err` is passed. Six alert events already reach Sentry through an explicit `reporter.capture` beside the log line (`payout.needs_review`, `transfer.needs_review`, `transfer.fee_absorbed`, `deposit.needs_review`, `sanctions.list_refused`, `recovery.notice_token_mismatch`), and `outbox.on_dead` is logged with `err`; the other error-level alert events of Phases 3–5 never reach Sentry. `ErrorReporter` has only `capture`. Process loggers come from `loggerFromEnv(service: "api" | "worker")` (`observability/src/fromEnv.ts`).
9. **Chain reads:** `ChainObserver` has `head`, `transfersInTx`, `txReceipt` and `transfersTo`, and no balance read. `TOKENS` enables Base USDC only. `MAX_ADDRESSES = 50`.
10. **Admin:** the repo has no admin identity, admin routes or admin web at all. Caddy serves two hosts (`PROD_HOST`, `STAGING_HOST`), with `/api/*` going to the api and everything else to web; `tools/deploy.test.ts` checks it with regexes and there is no `caddy validate` step. The migrator creates `settle_app_login` only. `payouts` has no `provider_ref` column (only `transfers` does). The ops CLI's syntax is `<positional> --note <text> [--yes]`, and migrations that seed config use actor `migration`.
11. **Webhook history:** no `/webhook/history` client exists, and webhooks are hints only (D27).
