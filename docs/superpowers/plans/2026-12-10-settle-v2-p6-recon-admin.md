# Settle V2 Phase 6: Reconciliation and Admin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Where this file lives.** `docs/superpowers/plans/2026-12-10-settle-v2-p6-recon-admin.md`, on branch `p6-recon-admin`, cut from `staging` at `4135a92` (Phases 1–5 merged). Checked against that code on 2026-12-10; see the note at the end.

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
- `docs/runbooks/compliance.md` §§4–6 (unfreeze, the chain check, escalation to the founder)

## Decisions made for this phase (controller calls; the founder can overturn them)

One line each: the decision, why, and the cost if it is wrong. "FOUNDER:" marks a call that needs the founder; the default given here is what gets built.

| # | Decision | Why | Cost if wrong |
|---|---|---|---|
| D1 | **The chain is the truth.** For each wallet and asset, `holder:{provider}:{account}:{asset}` is compared with that address's USDC balance read through `ChainObserver.tokenBalances`. The read is pinned at block `head − REQUIRED_CONFIRMATIONS[chain]`. `WalletProvider.balances` is called only for a wallet that already has an unexplained variance, and only as a second witness in the case evidence. | §15.3 overrides §7.5, which compares against the provider's balance. The provider allows about 5 requests a second, so asking it about 1,300 wallets every 15 minutes is too much load. | We would not see a disagreement between the provider and the chain on a wallet whose ledger matches the chain. |
| D2 | **Seven checks per run:**<br>1. wallet variance (`wallet_shortfall` / `wallet_surplus`)<br>2. the fee wallet (`settle:fee_wallet` against `OFFRAMP_FEE_RECIPIENT` on chain, `fee_wallet`)<br>3. negative user balances (`negative_balance`)<br>4. `user:reserved` against the sum of open reservations (`reserve_mismatch`)<br>5. payout state against provider status (`payout_mismatch`): each payout is checked once, at least 10 minutes after it turns terminal<br>6. non-terminal payouts and transfers older than `reconStuckSeconds` (`stuck_payout`, `stuck_transfer`)<br>7. held unsupported-asset deposits (`unsupported_asset`) | These are §7.5 and §15.8, plus the invariants the ledger relies on. | Each check is one function, so adding one is a small task. |
| D3 | **In-flight netting.** A variance is explained when `0 ≤ ledger − chain ≤ inFlightMax`. `inFlightMax` adds up, for each of the wallet's payouts and transfers whose money may have left and whose holder entry is not yet posted, its amount plus a fee allowance (the send's reserved fee, or `reconPayoutFeeAllowanceUsd` for a payout). In-flight items never explain a surplus. | An `unknown` outcome is a range, not a number. | A real loss smaller than the in-flight total stays hidden until those items settle. The next run after that sees it. |
| D4 | **Zero tolerance, two runs.** A variance opens a case only when two consecutive completed runs saw it in the same direction for the same subject.<br>Severity:<br>• `critical`: a shortfall of at least $1.00, a negative balance, a reserve mismatch or a payout mismatch<br>• `info`: anything below `reconInfoBelowUsd` ($1.00)<br>• `warn`: everything else<br>The design's "Tolerance $50.00" is only a display band on the Overview. | On-chain micro-USD amounts are exact, so a tolerance would only hide money. What two runs absorb is the gap between a deposit confirming on chain and the ledger crediting it. | A case opens 15 to 30 minutes later than it could. |
| D5 | **Schedule.** The `recon` loop runs at :00, :15, :30 and :45 Lagos time. "Run now" (Operations and up) enqueues `recon.run`.<br>• Only one run at a time: a unique partial index covers running runs, and a second start answers `RECON_RUNNING`.<br>• A run has a 10-minute deadline.<br>• A wallet whose read is `unknown` is recorded as unchecked and is never compared as zero. A run with any unchecked wallet ends `partial`.<br>• Two failed or partial runs in a row raise `recon.run_degraded`. | The design shows quarter-hour runs and "Run now". | — |
| D6 | **Nothing corrects money by itself.** The design's auto-fix preview, the "Auto-fixed" column and the `reconciliation.autofix*` flags are not built. A fix is a proposed adjustment (D8). | Spec §7.5: "reconciliation never auto-credits." The spec outranks the design. | Every cent of drift waits for two people. |
| D7 | **Case lifecycle:** `open` → `escalated` (optional) → `resolved`.<br>• Only a person resolves a case, and must give a reason. An approved adjustment linked to the case resolves it in the same transaction.<br>• If a later run finds the variance has gone, the case gets `cleared_at` and shows "Cleared on its own at {time}", but it stays open until a person resolves it.<br>• There is one unresolved case per `(kind, subject_key)`.<br>• Every step appends a row to `recon_case_events`, which is the evidence trail. | Nothing that once looked wrong may disappear without a person seeing it. | One extra click on cases that cleared themselves. |
| D8 | **Adjustments come from templates only.**<br>• Templates: `credit_user`, `debit_user`, `holder_loss`, `holder_surplus`, `suspense_to_user`, `fee_wallet_sweep`, and `reverse` of an approved adjustment.<br>• Never `user:reserved`.<br>• Idempotency key `adjustment:{id}`.<br>• The maker proposes; a different admin approves.<br>• The database enforces it: `CHECK (decided_by <> proposed_by)`, plus a trigger that refuses any `adjustment` journal entry with no approved `adjustments` row behind it. | With free-form postings, a typo becomes a money movement. Spec §6: "need two approvers". | A correction no template covers needs a code change. |
| D9 | **FOUNDER:** an adjustment of **$100.00 or more** needs an **Owner** as the checker. Below that, an Owner or Operations may check. This is the config value `adjustmentOwnerAboveUsd`, default `"100.00"`. | The design says "Variance above $100 needs an Owner". | It is config, so the founder changes it in the console. |
| D10 | **FOUNDER:** users are not told about corrections. An adjustment sends no notice and adds no activity row. `debit_user` is refused (`ADJUSTMENT_INSUFFICIENT`) if it would take `user:available` below zero, because there is no debt model. | The design says "The user is not notified." Clawback policy is the founder's call. | The founder asks for a notice template later. |
| D11 | **New ledger accounts:**<br>• `settle:suspense` (kind `settle_suspense`, credit-normal): unexplained money on chain until it is attributed<br>• `settle:losses` (kind `settle_losses`, debit-normal): a shortfall that Settle covers<br>• `external:fee_sweeps` (kind `external`): money moved out of the fee wallet | Every template needs a named counterpart. Holding money in suspense is better than guessing whose it is. | Renaming means a migration. |
| D12 | **Admin is a separate service and database role.**<br>• `settle_admin` (NOLOGIN) is a member of `settle_app`. It also gets `INSERT` on `config_versions` and on the admin, recon and adjustment tables.<br>• `settle_admin_login` logs in and is used by `admin-api` alone.<br>• A new function, `settle_privileged()`, returns true for the table owner or a member of `settle_admin`. The three owner-only guards from 0027 and 0034 switch to it. | The console must change config and clear freezes (spec §2, §9). Without this, a compromised customer api could do those things too. | Compromising `admin-api` gives the attacker an unfreeze. Passkeys and audit are what stand in the way. |
| D13 | **The console is `apps/web` under `/admin/*`, on the admin host only.**<br>• Caddy on the main host answers 404 for `/admin*` and `/api/admin/*`.<br>• Caddy on the admin host redirects every other page path to `/admin` and proxies `/api/admin/*` to `admin-api:4001`.<br>• In development, a Next rewrite sends `/api/admin/v1/*` to `ADMIN_API_ORIGIN`. | It keeps one Next build on the $8 box (hosting budget). | A Caddy mistake would expose the console's pages. They hold no data without an `admin-api` session. |
| D14 | **Passkeys only** (WebAuthn): `userVerification: "required"`, discoverable credentials, attestation `none`.<br>• The design's "authenticator" means a passkey on the device, not TOTP.<br>• No password, and no email-code fallback.<br>• A lost passkey: another passkey of the same admin, or an Owner re-invites them.<br>• If the last Owner is lost: `pnpm ops:admin:invite <email> --role owner` over the owner connection.<br>• A sign counter that moves backwards (a cloned key) refuses the sign-in and raises `admin.passkey_counter_regressed`. | Spec §9: "passkeys required". | Losing every Owner passkey costs one CLI run on the server. |
| D15 | **Admin sessions.**<br>• Cookie `__Host-settle_admin`: HttpOnly, Secure, SameSite=Strict, no Domain.<br>• An opaque 32-byte token, stored as sha256 in `admin_sessions`.<br>• Lasts 12 h from sign-in and ends after 30 minutes idle.<br>• Every mutating request needs `x-settle-admin: 1` and `Origin` equal to `ADMIN_ORIGIN`.<br>• **Sudo:** every write except adding a note and escalating needs a passkey assertion from the last 5 minutes (`ADMIN_SUDO_REQUIRED`). | This follows the customer session model (ADR 0005), made stricter for staff. | Staff tap their key more often. |
| D16 | **Roles:** Owner, Operations, Support and Read-only, with the design's 13-row permission matrix copied exactly into `contracts/src/admin.ts` (`ADMIN_PERMISSIONS`). Five rows the design lacks are added:<br>• `pii.reveal`: Owner, Operations, Support<br>• `cases.decide`: Owner, Operations<br>• `users.unfreeze`: Owner, Operations<br>• `contacts.confirm`: Owner<br>• `passkeys.own`: everyone<br>The api enforces permissions; the web only hides what a role cannot use. | This is the design. Founder-only CLI actions map to Owner (D23). | A row changes in one table. |
| D17 | **One audit log.** `ops_audit` gains nullable columns: `admin_id`, `category`, `target`, `before`, `after`, `request_id`, `auth`.<br>• CLI rows keep working unchanged.<br>• Every admin write inserts its row in the same transaction as the change.<br>• A reveal is audited before the value leaves the server.<br>• Every reason must pass `checkNote` (the CLI's `noteOf`, moved to application): no ID, account or phone number, no date, no email. | The design: "Every admin action, with who, what changed and why." The log must not itself become a store of personal data. | Staff have to name things by id. |
| D18 | **Masking.**<br>• Contacts go through `maskContact`. Bank accounts show `···last4`.<br>• **BVN and NIN never appear in the console at all,** only "verified".<br>• A reveal covers an email, a phone or a bank account number. It needs `pii.reveal`, sudo and a reason, and is capped at 20 per admin per hour. | Spec §9: personal-data minimisation. | Support asks an Operations admin to look at an ID record through the CLI. |
| D19 | **Fees and limits.**<br>• NG only: corridor tabs wait for a second country.<br>• The editable keys come from the registry `CONFIG_EDITABLE`, with label, help, unit and bounds.<br>• A change writes a new version, effective now or at a set time (60 s in the past up to 90 days ahead).<br>• "Cancel scheduled change" writes a new version holding the value in effect now.<br>• **A kind with a pending scheduled version refuses any new change** (`CONFIG_SCHEDULE_PENDING`). `ConfigRepo.effective` picks the highest version, so a later "now" change would silently override the scheduled one.<br>• Both the console and `pnpm config:set` go through the shared `setConfig`. | ADR 0007; versions are never edited. | Someone has to cancel a scheduled change before making an urgent one. |
| D20 | **Flags are global only.**<br>• The console lists every `featureFlagsShape` key with On/Off and its history.<br>• `payoutsPaused` and `sendsPaused` are kill switches: they need a reason and sudo, but no typed CONFIRM.<br>• Per-user and percentage targeting (the design's "Rules" section) is **not built**: no current flag needs it, and adding it would change flag resolution in every money flow. | YAGNI. Spec §10's targeting waits for a flag that needs it. | The design's rules UI waits. |
| D21 | **Users.**<br>• The design's Suspend/Reinstate is our freeze/unfreeze. The buttons read "Freeze"/"Unfreeze" and the status reads "Frozen".<br>• The copy is corrected to the Phase 5 rules: a frozen person can still sign in, see their balance and get paid.<br>• Unfreeze runs the Phase 5 chain check. If it refuses, the path is the Owner's "Confirm contacts".<br>• The waitlist and country filters are dropped: there is no waitlist.<br>• "Unlock code lockout" clears the user's `code:contact:*` and `stepup:user:*` rate events.<br>• "Resend wallet provisioning" appears only while `walletStatus ≠ ready`.<br>• Sessions show the device and when each started, with no location: we keep no IP history. | Phase 5 D9 and D20 are the rules. | Copy differs from the design by a few words. |
| D22 | **A compliance cases screen** (missing from the design, drawn in Task 1) maps the ops CLI:<br>• `case:close`, `kyc:decide`, `unfreeze` and `recovery:release`: Operations and up<br>• confirm contacts: Owner<br>• `id:release` and `recovery:reset-bank` stay in the CLI only: they are rare and need typed numbers.<br>`recovery:held` becomes a masked, audited read. | Phase 5 D14: "Phase 6 replaces the CLI with console screens." | — |
| D23 | **Confirm contacts** (carried item). The founder has called the owner and is satisfied. They choose either the old-contacts snapshot of one change in the chain, or the current contacts. In one transaction, under the user-row lock:<br>• restore that snapshot<br>• revoke every session<br>• mark the chain's live changes undone<br>• end the held recoveries<br>• clear the freeze and close the `not_me` cases<br>• audit `contacts:confirm` and `unfreeze`<br>No contact value is ever typed: a snapshot is chosen by change id. It exists as the CLI command `pnpm ops:confirm-contacts`, founder-only by runbook, and as the console action, which is Owner-only. | Today this path is hand-written SQL, and it must exist before the first real escalation. | In the CLI, "founder-only" is a runbook rule, not something the code enforces. |
| D24 | **`lockUser` becomes `FOR NO KEY UPDATE`.** It still conflicts with sign-in's `FOR SHARE`, so a contact change still waits for a sign-in in flight. It no longer blocks the `FOR KEY SHARE` a foreign-key check takes. It also removes the upgrade that `completeRecovery` and `notMe` make inside one transaction, from `lockCashoutProfile`'s NO KEY UPDATE to FOR UPDATE. That upgrade is the same deadlock shape that commit b2e3bf3 fixed. | Postgres lock conflict table: FOR SHARE conflicts with FOR NO KEY UPDATE, and FOR KEY SHARE does not. | None known. Two regression tests pin both properties. |
| D25 | **Ops alerting.** `ErrorReporter.message(event, context)` sends to Sentry `captureMessage` with `fingerprint: [event]`. `alertingLogger` forwards every error-level event in `ALERT_EVENTS` to it.<br>**`bvn_not_found` spike:** at least 5 BVN `not_found` results in the last hour, making up at least 50% of the answered BVN confirmations in that hour, raises `kyc.bvn_not_found_spike` (at most once an hour).<br>**FOUNDER:** the Sentry alert rule and the email it goes to. Default: one rule, "any new issue tagged alert → founder's email". | Today only exceptions reach Sentry. The error-level alert lines added in Phases 3–5 reach nobody. | A noisy event can be removed from `ALERT_EVENTS`. |
| D26 | **Finding m6.** A read that decrypts contact changes audits `unfreeze:read-contacts` whenever any change was opened, not only when the chain is non-empty. | Every read of personal data is audited (Phase 5 D14). | — |
| D27 | **Spec §7.5's "missed webhooks: `/webhook/history`" is not built.**<br>• Webhooks are only hints, and credits come from the chain (§15.3), so a missed webhook costs time, not money.<br>• Collections reconciliation waits for Phase 7, which builds collections. | — | One more check later, if OnSwitch starts carrying money facts in webhooks. |
| D28 | **FOUNDER: admin hosts.**<br>• Defaults: `admin.settleme.cash` for production and `admin.staging.settleme.cash` for staging.<br>• They need DNS A records to the server.<br>• The WebAuthn rpID is the host. Moving host invalidates every passkey (re-invite). | Outside account (DNS). | A re-invite for each admin. |
| D29 | **Bootstrap.** `pnpm ops:admin:invite <email> --role owner\|operations\|support\|read_only --note <text>` runs over the owner connection and prints a one-time join link that lasts 48 hours. This is how the first Owner gets in. After that, invites come from the console and go out by email (`admin_invite`). | The first admin has no one to invite them. | — |

**Out of scope:**
- per-user and percentage flags (D20)
- collections reconciliation (D27)
- mobile admin
- admin notifications other than invites
- a customer-visible record of corrections (D10)

## Global Constraints

- **Dependency rule:** `contracts ← domain ← application ← {persistence, adapters/*} ← apps/*`, enforced by `pnpm depcruise`. Only composition roots import adapters, and `@simplewebauthn/server` appears only in `packages/adapter-webauthn`.
- **Provider names:** a provider name appears only in its adapter, env key names, its webhook route and the composition roots (`tools/providerNames.test.ts`). Console copy says "provider", as the design does.
- **Outcomes:**
  - Every port call returns `Outcome` and has a 10 s deadline.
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
  - requires a reason that passes `checkNote`, at most 500 characters;
  - writes its `ops_audit` row in the same transaction;
  - requires `x-settle-admin: 1` and a matching `Origin`.
- **PII:**
  - masked by default, and reveals are audited (D18);
  - BVN and NIN are never returned by `admin-api`;
  - no contact, account number, ID number, passkey public key, token or challenge is ever logged.
- **Copy:**
  - follows LOCKED.md: plain, calm and short, no exclamation marks, no icons, Geist only, and colour only for failure;
  - every failure says what failed, what is shown instead, that nothing moved, and what happens next (design `#states`).
- **Migrations:** new ones start at `0035`. Applied migrations are never edited.
- **TDD:** a failing test comes before the code, in every task. No test or tool calls a live provider.
- **Verification per task:** `pnpm turbo build typecheck lint test --concurrency=2 && pnpm depcruise`. The forced full run (`--force`) happens after Tasks 9, 16 and 20 (Phase 5 ruling, line 17).
- **Commits:** every message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A recon run while a cash-out is in flight.** The payout is `funded`, so the money has left the chain but the holder is not yet debited. Seen from the chain, the wallet is short by the payout amount. No case opens, because the in-flight netting explains it (D3).
   - Pinned by Task 9, test `a funded cash-out in flight opens no shortfall case`.
   - Also pinned by Task 7, `walletVariance` with `ledger 100, chain 40, inFlightMax 60 → none`.
2. **The chain read fails for some wallets.** `tokenBalances` answers `unknown`, or leaves addresses out. Those wallets are marked unchecked. No case opens, no case clears, and the run ends `partial`. Two in a row raise an alert.
   - Pinned by Task 9, tests `an unreadable wallet is unchecked, never zero` and `two partial runs in a row raise recon.run_degraded`.
3. **The same person tries to be both maker and checker.** They might use two browser sessions, or have their role changed between proposing and approving. The approval is refused with `ADJUSTMENT_SAME_ADMIN`, and the database refuses it too.
   - Pinned by Task 10, tests `the maker cannot approve from another session` and `an approver demoted to Support is refused`.
   - Pinned by Task 8, test `the database refuses decided_by equal to proposed_by`.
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
    - the audit rows "Ran auto-fix".
  - Reconciliation subtitle: "Every 15 minutes the ledger is checked against the chain: each wallet's balance, the fee wallet, reservations, payouts against the provider, and anything stuck. Nothing is corrected automatically."
  - Users (D21):
    - drop the waitlist tab and the country filter;
    - Suspend/Reinstate becomes "Freeze user"/"Unfreeze user", and the chip reads "Frozen";
    - Freeze confirm copy: "They can still sign in, see their balance and get paid. Nothing can leave their account until it is unfrozen."
  - Flags (D20): show only the real keys (`payoutsPaused`, `sendsPaused`, `withdrawalsEnabled`, `offrampFromAccount`, `tier2Enabled`, `tier3Enabled`, `recoveryEnabled`, `tier2RequiresBvn`), with no Rules section. `payoutsPaused` and `sendsPaused` are kill switches.
  - Fees and limits (D19):
    - drop the corridor tabs;
    - rows come from `CONFIG_EDITABLE` (Task 5): cash-out fee; minimum cash-out; for each tier, daily limit, per-transaction limit and daily receive review threshold; minimum send; quote lifetime.
  - Team (D14): the subtitle becomes "Admins sign in with a passkey: a security key, or the one built into their phone or laptop. Money settings, meaning fees, limits, flags and kill switches, need Owner or Operations." The "Two-step sign-in" column becomes "Passkeys", showing a count and kinds.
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
- Test: `packages/persistence/src/repos/accountRepo.test.ts`

**Interfaces:**
- `lockUser(userId)` runs `SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE` (Drizzle `.for("no key update")`). Its signature is unchanged.

- [ ] **Step 1: Write failing tests** against the real database, each with two connections:
  - `a contact change still waits for a sign-in holding the user row FOR SHARE`. Tx A runs `findUserIdByContact` (FOR SHARE) and holds it. Tx B runs `replaceContact`. Assert that B has not finished after 300 ms, then that B finishes after A commits.
  - `a contact change does not block a foreign-key check on the user`. Tx A runs `replaceContact` and holds it. Tx B inserts a `step_up_codes` row for the same user (an FK KEY SHARE). Assert that B commits while A is still open.
  - `recovery completion and a step-up verify on one user cannot deadlock`. Tx A runs `lockCashoutProfile`, then `replaceContact`. Tx B updates its step-up code row twice (the b2e3bf3 pattern). Both are interleaved with barriers. Assert that both commit and neither throws `40P01`.
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/persistence -- accountRepo`. Expected: the second and third tests FAIL (B times out or `40P01`).
- [ ] **Step 3:** Change `lockUser` to `.for("no key update")` and update the comments.
- [ ] **Step 4:** Run the full pipeline. Expected: pass, including Phase 5's `recovery` and `notMe` race tests.
- [ ] **Step 5:** Commit `fix(persistence): the contact-change lock is FOR NO KEY UPDATE, so it cannot deadlock a key check`.

### Task 3: Ops alerting, and the `bvn_not_found` spike

**Files:**
- Modify:
  - `packages/ports/src/system.ts` (`ErrorReporter.message`)
  - `packages/observability/src/sentry.ts` and `index.ts`
  - `apps/api/src/compose.ts`, `apps/worker/src/compose.ts`
  - `packages/persistence/src/repos/complianceRepo.ts` with `packages/ports/src/repos.ts` (`ComplianceRepo.bvnOutcomesSince`)
  - `apps/worker/src/worker.ts`, `apps/worker/src/health.ts`
- Create:
  - `packages/observability/src/alerting.ts` (+ test)
  - `packages/application/src/compliance/bvnSpike.ts` (+ test)
  - `apps/worker/src/loops/monitors.ts` (+ test)

**Interfaces:**
- `ErrorReporter.message(event: string, context?: Record<string, unknown>): void`.
  - Sentry: `captureMessage(event, { level: "error", fingerprint: [event], tags: { alert: "true" }, extra: scrubbed })`.
  - `noopReporter.message` does nothing.
- `ALERT_EVENTS: ReadonlySet<string>`. It holds every existing error-level alert event:
  - `payout.needs_review`, `payout.fund_unrecorded`, `payout.late_watch`
  - `transfer.needs_review`, `transfer.fee_absorbed`, `deposit.needs_review`
  - `compliance.case_opened`, `sanctions.list_refused`, `recovery.notice_token_mismatch`, `notify.security_no_secret`
  - `outbox.on_dead`
  - and Phase 6's `recon.case_opened` (critical only), `recon.run_degraded`, `kyc.bvn_not_found_spike` and `admin.passkey_counter_regressed`.
- `alertingLogger(base: Logger, reporter: ErrorReporter, events?: ReadonlySet<string>): Logger`. It passes every call through to `base`. An `error` call whose event is in `events` also calls `reporter.message(event, fields)`. A reporter that throws never breaks the caller.
- `ComplianceRepo.bvnOutcomesSince(since: Date): Promise<{ answered: number; notFound: number }>`. It counts BVN `identity_checks` rows created since `since` with a final status: `answered` is every final status, and `notFound` is `status = 'not_found'`.
- `BVN_SPIKE = { windowMs: 3_600_000, minNotFound: 5, minShare: 0.5 }`.
- `checkBvnSpike(deps: { uow; clock; log }, lastAlertAt: Date | null): Promise<Date | null>`. It logs `kyc.bvn_not_found_spike` at error level with `{ notFound, answered }` when both thresholds are met and `lastAlertAt` is null or an hour or more old. It returns the new `lastAlertAt`.
- `monitors` loop: every 15 minutes it runs `checkBvnSpike`, and it beats `HealthLoop` `"monitors"` (stale after `3 × 15 min + handlerMs`).

- [ ] **Step 1: Write failing tests:**
  - `alertingLogger sends a listed error event to the reporter once`.
  - `an unlisted error event and a listed warn event are not sent`.
  - `a throwing reporter never breaks the log call`.
  - `sentry message uses the event as the fingerprint and scrubs extra`.
  - `bvnOutcomesSince counts only final BVN checks since the time`.
  - `five not_found of eight answered in the hour alerts` (5/8 ≥ 0.5).
  - `five not_found of twelve answered does not alert` (5/12 < 0.5).
  - `four not_found of four does not alert`.
  - `a second spike within the hour does not alert again`.
  - `the worker composes its logger through alertingLogger`, in `apps/worker/src/compose.test.ts`, and the same for the api.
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
- `checkNote(raw: string | undefined): { note: string } | { error: string }`. This is the CLI's `noteOf` rule word for word, with the same error texts. The CLI calls it.
- `ComplianceRepo.lastAuditAt(action: string, subjectId: string): Promise<Date | null>` replaces the CLI's raw `lastUnfreezeOf` SQL.
- `AuditActor = { actor: string }`. Task 11 widens it.
- `userChain(r: Repos, userId: string, now: Date): Promise<{ chain: NotMeChain; opened: boolean }>`. It is the CLI's `chainOf`, with `since` read through `lastAuditAt("unfreeze", userId)`. `opened` is true when `contactChangesOf` returned at least one change (**m6**).
- `chainRefusal(c: NotMeChain, now: Date): string[]` is the CLI's `refusalOf`, and `chainLines(c, now): string[]` is `printChain`'s lines. Both keep their texts exactly.
- `unfreezeUser(deps: { uow; clock }, i: { userId: string; actor: AuditActor; note: string; release: string[] }): Promise<{ kind: "done"; closed: number; released: number; skipped: string[]; ended: number } | { kind: "refused"; lines: string[]; opened: boolean }>`.
  - It moves `runUnfreeze`'s `--yes` transaction over unchanged.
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
- **`riskSettingsShape` gains** the following. Each is also added to `ADDED_RISK_KEYS` with its seed.

  | Key | Type and bounds | Seed |
  |---|---|---|
  | `reconInfoBelowUsd` | positive usd | `"1.00"` |
  | `reconStuckSeconds` | int, 300–86 400 | `1800` |
  | `reconPayoutFeeAllowanceUsd` | positive usd | `"0.50"` |
  | `adjustmentOwnerAboveUsd` | positive usd | `"100.00"` |
  | `adjustmentMaxUsd` | positive usd, at least `adjustmentOwnerAboveUsd` | `"10000.00"` (a proposal above it is refused) |

- **`0035_config_recon.sql`:**
  - seeds a new `risk_settings` version as `0020` does: `c.value || '{...}'::jsonb` over the latest version, with actor `seed` and reason `phase 6 reconciliation settings`;
  - replaces `ledger_accounts_kind_check` (as `0015` does) to add `settle_suspense` and `settle_losses`.
- **`AccountKind`** gains `"settle_suspense"` and `"settle_losses"`. `normalSide`: `settle_losses` is debit-normal, `settle_suspense` credit-normal.
- **Account key builders:** `settleSuspense()` gives `"settle:suspense"`, `settleLosses()` gives `"settle:losses"`, `externalFeeSweeps()` gives `"external:fee_sweeps"`.
- **`contracts/src/admin.ts`:**
  - `ADMIN_ROLES = ["owner", "operations", "support", "read_only"] as const`, with labels "Owner", "Operations", "Support", "Read-only".
  - `ADMIN_PERMISSIONS`: a record from permission key to the roles allowed, with the D16 rows. In design order:
    `view`, `audit.read`, `notes.add`, `codes.unlock`, `wallet.reprovision`, `recon.escalate`, `users.freeze`, `recon.resolve`, `adjustments.propose`, `adjustments.approve`, `config.fees`, `config.flags`, `config.kill`, `team.manage`, then `pii.reveal`, `cases.decide`, `users.unfreeze`, `contacts.confirm`, `passkeys.own`.
    Each carries its design label (for example "Post ledger adjustments") and `money: true` on the three money-settings rows.
  - `can(role: AdminRole, perm: AdminPermission): boolean`.
  - `AdminActor = { adminId: string; role: AdminRole; name: string; sessionId: string; requestId: string; auth: string }`: who is acting, from the session (Task 12); Tasks 10 and 15 take it.
  - `NEEDS_SUDO: ReadonlySet<AdminPermission>`: every write permission except `notes.add` and `recon.escalate`.
  - `CONFIG_EDITABLE`: an array of `{ kind; path: string[]; label; help; unit: "bps" | "usd" | "seconds"; min; max }`. Labels and help come from the design where it has them: "Cash-out fee" / "Taken from the amount cashed out. Shown to users as an amount.", and "Minimum cash-out" / "Smallest cash-out a user can start." The rows:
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
    Every amount in them is a decimal string. Fields are listed in the tasks that fill them.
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
  | `CONTACT_TAKEN` | 409 |
- **`NotifyTemplate`** gains `admin_invite`, by email only.
  - Subject: "You're invited to Settle Admin".
  - Text: "{inviter} invited you to Settle Admin as {role}. Create your passkey within 48 hours: {link}. If you weren't expecting this, you can ignore this email."

- [ ] **Step 1: Write failing tests:**
  - `risk settings need the five recon keys, and adjustmentMaxUsd is at least adjustmentOwnerAboveUsd`.
  - `a risk_settings version stored before 0035 reads the seeded recon defaults`.
  - `the migration copies owner-set values and adds the recon keys` (`migration0035.test.ts`).
  - `ledger_accounts accepts settle_suspense and settle_losses`.
  - `can matches the design matrix for every role`. This is a table test with all 13 design rows, copied from `PERMS` in `settle-admin.html`, plus the five D16 rows.
  - `every write permission but notes.add and recon.escalate needs sudo`.
  - `every CONFIG_EDITABLE path exists in its shape`.
  - `admin_invite renders the link and the role, with no exclamation mark`.
  - `every new error code maps to its status`.
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/contracts --filter=@settle/persistence --filter=@settle/domain --filter=@settle/api`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(config): reconciliation settings, admin roles and permissions, new ledger accounts`.

### Task 6: `ChainObserver.tokenBalances`

**Files:**
- Modify:
  - `packages/ports/src/providers.ts`
  - `packages/adapter-evm/src/observer.ts` (+ `observer.test.ts`)
  - `packages/fakes/src/fakeChain.ts`
  - `packages/fakes/src/conformance/chainObserver.ts`
- Create: `packages/adapter-evm/src/fixtures/balanceOf-batch.json`, holding recorded JSON-RPC batch responses with the addresses replaced.

**Interfaces:**
- `ChainObserver.tokenBalances(chain: Chain, addresses: string[], atBlock: bigint): Promise<Outcome<Array<{ address: string; asset: Asset; amount: Usd }>>>`.
  - It covers every enabled token in `TOKENS` for `chain`.
  - It returns one entry per address and token it read. An address it could not read is left out.
  - It takes at most `MAX_ADDRESSES` (50) addresses per call.
  - The EVM adapter sends one JSON-RPC batch of `eth_call balanceOf(address)` at `atBlock`.
  - A batch error is `unknown`. A single failed item leaves that address out.
- Fake: `setBalance(chain, address, asset, amount)` and `clearBalances()`. An address ending `dead` is always left out (an unreadable wallet).

- [ ] **Step 1: Write failing tests:**
  - `balances are read at the pinned block` (assert the `eth_call` block tag is `0x` plus the hex of `atBlock`).
  - `a failed item omits that address and keeps the rest`.
  - `a batch timeout is unknown`.
  - `a balance scales by the token's decimals` (6 → as-is).
  - `more than 50 addresses is rejected before any call`.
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
  - Every other kind is `info` below `infoBelow` and `warn` from it.
- `opensCase(prev: { direction: string } | null, cur: { direction: string }): boolean`. It is true only when `cur.direction !== "none"` and `prev?.direction === cur.direction`.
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
- [ ] **Step 3:** Implement. Run it again. Expected: PASS.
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
  - `packages/ports/src/repos.ts` (`ReconRepo`, `AdjustmentRepo`, and in `Repos`: `recon`, `adjustments`)

**Interfaces:**
- **`0036_recon.sql` tables:**
  - `recon_runs`: `id uuid`, `label`, `trigger` (`scheduled` \| `manual`), `requested_by uuid NULL`, `started_at`, `finished_at`, `status` (`running` \| `completed` \| `partial` \| `failed`), `block_number numeric`, `wallets_checked`, `wallets_unchecked`, `found`, `opened`, `error_code`.
    - `CREATE UNIQUE INDEX recon_runs_one_running ON recon_runs ((true)) WHERE status = 'running'`.
  - `recon_observations`: `run_id`, `kind`, `subject_key`, `direction`, `amount numeric`, `ledger numeric`, `chain numeric`, `in_flight numeric`, `at`.
    - Primary key `(run_id, kind, subject_key)`.
    - Only unexplained observations, and observations of subjects with an unresolved case, are stored.
    - Retention purges rows older than 30 days (add `recon_observations` to `RetentionKind`).
  - `recon_cases`: `id uuid`, `serial text UNIQUE` (`'D-' || nextval('recon_case_serial')`, starting at 1001), `kind`, `subject_key`, `user_id uuid NULL`, `severity`, `status` (`open` \| `escalated` \| `resolved`), `amount numeric`, `ledger numeric NULL`, `chain numeric NULL`, `opened_run_id`, `last_run_id`, `opened_at`, `cleared_at NULL`, `escalated_by`, `escalated_at`, `resolved_by`, `resolved_at`, `resolution_note`, `adjustment_id NULL`.
    - Unique `(kind, subject_key) WHERE status <> 'resolved'`.
    - A trigger keeps a resolved case resolved.
  - `recon_case_events`: append-only, using the `ops_audit_append_only` pattern. Columns `case_id`, `at`, `actor`, `event` (`opened` \| `seen` \| `cleared` \| `escalated` \| `resolved` \| `adjustment_proposed` \| `adjustment_posted` \| `adjustment_rejected`), `detail jsonb`.
  - `adjustments`: `id uuid`, `serial` (`ADJ-` sequence), `template`, `spec jsonb`, `amount numeric CHECK (amount > 0)`, `user_id NULL`, `recon_case_id NULL`, `reverses_id NULL REFERENCES adjustments`, `reason`, `proposed_by uuid NOT NULL`, `proposed_at`, `status` (`proposed` \| `approved` \| `rejected` \| `cancelled`), `decided_by NULL`, `decided_at NULL`, `decision_note NULL`, `entry_id uuid NULL`.
    - `CHECK (decided_by IS NULL OR decided_by <> proposed_by)`.
    - A trigger allows status changes only from `proposed`, and keeps `spec`, `amount` and `proposed_by` immutable.
    - `UNIQUE (reverses_id) WHERE status IN ('proposed','approved')`: one live reversal at a time.
  - `payouts.recon_checked_at timestamptz NULL`, with `GRANT UPDATE (recon_checked_at)` to `settle_app`.
  - **Journal guard:** `journal_entries_adjustment_guard`, BEFORE INSERT. When `NEW.kind = 'adjustment'`, it requires an `adjustments` row with `'adjustment:' || id = NEW.idempotency_key` and `status = 'approved'`. Otherwise it raises `insufficient_privilege`. This binds the owner too.
  - **Grants to `settle_app`:**
    - `SELECT` on all four tables;
    - `INSERT` on `recon_runs`, `recon_observations`, `recon_cases` and `recon_case_events`;
    - `UPDATE` on the run's status columns and on the case's `last_run_id`, `amount`, `ledger`, `chain`, `severity` and `cleared_at`.
    - Nothing on `adjustments`. Task 11 grants it to `settle_admin`.
- **`ReconRepo`:**
  - `startRun({ id, label, trigger, requestedBy, startedAt }): Promise<boolean>`: false when a run is already running.
  - `finishRun(id, { status, finishedAt, blockNumber, walletsChecked, walletsUnchecked, found, opened, errorCode })`.
  - `recentRuns(limit)`.
  - `lastFinished(n): Promise<Array<{ id; status }>>`.
  - `previousCompletedRun(beforeStartedAt): Promise<string | null>`.
  - `reconWallets(chain): Promise<Array<{ userId; provider; providerAccountId; address }>>`.
  - `holderBalances(): Promise<Map<string, Usd>>`.
  - `inFlightByHolder(feeAllowance: Usd): Promise<Map<string, Usd>>`, per D3, in SQL:
    - payouts in `funding`, `funding_unknown`, `funded`, `processing`, `returning` and `needs_review` with no `payout:{id}:complete|sent|late_sent` entry: amount plus `feeAllowance`;
    - transfers in `sending`, `send_unknown` and `send_unseen`: amount plus `fee_reserved`;
    - transfers in `sent` with no `transfer:{id}:complete` entry: `fee_reserved` only.
  - `negativeUserBalances(): Promise<Array<{ accountKey; userId; amount }>>`.
  - `reserveMismatches(): Promise<Array<{ userId; reserved; open }>>`.
  - `payoutsToReconcile(terminalBefore, limit): Promise<Array<{ id; state; providerRef }>>`, for terminal payouts other than `needs_review` with `recon_checked_at` null.
  - `markPayoutReconciled(id, at)`.
  - `stuck(before): Promise<Array<{ kind: "stuck_payout" | "stuck_transfer"; id; userId; amount; since }>>`.
  - `unsupportedDeposits(): Promise<Array<{ id; userId; rawAmount; tokenContract }>>`.
  - `observe(o)`.
  - `observation(runId, kind, subjectKey)`.
  - `openOrUpdateCase(c): Promise<{ caseId; serial; opened: boolean }>`: it inserts with `ON CONFLICT` on the partial unique index, or updates `last_run_id` and the amounts. It appends `opened` or `seen`.
  - `markCleared(kind, subjectKey, runId, at)`: it sets `cleared_at` once and appends `cleared`.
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
  - `decide(id, { status: "approved" | "rejected" | "cancelled"; by; at; note; entryId? }): Promise<boolean>`, only from `proposed`.

- [ ] **Step 1: Write failing tests** against the real database:
  - `a second running run is refused`.
  - `one unresolved case per kind and subject, and a resolved case stays resolved`.
  - `case events are append-only, even for the owner`.
  - `the database refuses decided_by equal to proposed_by`.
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
  - `apps/worker/src/worker.ts`, `apps/worker/src/health.ts` (`HealthLoop` gains `"recon"`, stale after `3 × 15 min + RECON_PASS_TIMEOUT_MS`)
  - `apps/worker/src/types.ts` (`reconIntervalMs`)
  - `apps/worker/src/compose.ts` (the outbox topic `recon.run`)
  - `apps/worker/src/loops/retention.ts`

**Interfaces:**
- `RECON_PASS_TIMEOUT_MS = 600_000`, `PAYOUT_RECON_BATCH = 50`, `PAYOUT_RECON_SETTLE_MS = 600_000`.
- `runReconciliation(deps: { uow; clock; observer: ChainObserver; wallet: WalletProvider; offramp: OfframpProvider; feeRecipient: string; chains: readonly Chain[]; log; signal?: AbortSignal }, i: { runId: string; trigger: "scheduled" | "manual"; requestedBy: string | null }): Promise<{ status: "completed" | "partial" | "failed" | "busy"; found: number; opened: number }>`.
  - `busy` means `startRun` answered false.
  - **Per chain:**
    1. `head` minus `REQUIRED_CONFIRMATIONS` gives `B`.
    2. Read `reconWallets` and call `tokenBalances` in batches of 50 at `B`.
    3. For each wallet read, compare `holder:{provider}:{account}:USDC` from `holderBalances` with the chain amount, using `inFlightByHolder`.
    4. Wallets that are missing are counted as unchecked. Their unresolved cases are neither seen nor cleared.
  - **Fee wallet:** `settle:fee_wallet` against `feeRecipient` at `B`, as kind `fee_wallet`. It is explained only when equal.
  - **Then:** `negativeUserBalances`, `reserveMismatches`, `stuck(now − reconStuckSeconds)` and `unsupportedDeposits`.
  - **Payouts:** `payoutsToReconcile(now − PAYOUT_RECON_SETTLE_MS, 50)`, then `offramp.status` for each.
    - ours `completed` matches provider `completed`;
    - ours `failed` or `returned` matches provider `failed`, `reversed` or `blocked`;
    - anything else is a `payout_mismatch`;
    - `unknown` leaves the payout unmarked for the next run.
  - **Cases:** each unexplained finding is observed.
    - A case opens or updates when `opensCase(previousObservation, current)`.
    - The non-wallet kinds open on the first sighting, because they have no timing lag.
    - A subject with an unresolved case and no finding this run is `markCleared`. Wallet subjects clear only when they were checked this run.
  - **Second witness:** for a wallet case that opens, `wallet.balances` is called once, and its answer is appended to the case events as `{ provider: amount | "unknown" }`.
  - **Logging:**
    - a critical case that opens logs `recon.case_opened` at error level, which is an alert (Task 3);
    - warn and info cases log at info;
    - fields are the serial, kind and severity only.
- `runSlot(now: Date): Date` gives the next quarter hour, Lagos time.
- **Loop:** sleep until `runSlot`, then run with `trigger: "scheduled"`.
  - Skip the slot when a run finished less than 10 minutes ago.
  - Beat `recon` after any finished run.
  - After each run, read `lastFinished(2)`. When both are `failed` or `partial`, log `recon.run_degraded` at error level.
- **Handler:** `recon.run` with payload `{ runId, requestedBy }` calls `runReconciliation` with `trigger: "manual"`. `busy` is done, not a retry: the console shows the run already in progress.

- [ ] **Step 1: Write failing tests:**
  - `a matching wallet opens nothing`.
  - `a funded cash-out in flight opens no shortfall case` (Review Focus 1).
  - `a shortfall seen in two runs opens one critical case with the provider balance as evidence`.
  - `a shortfall seen once opens nothing`.
  - `a surplus opens a warn case and is never explained by in-flight items`.
  - `an unreadable wallet is unchecked, never zero, and the run is partial` (Review Focus 2; fake address ending `dead`).
  - `an unchecked wallet does not clear its open case`.
  - `a variance that disappears marks the case cleared and leaves it open`.
  - `a negative user balance opens a critical case on the first run` (posting the negative balance with the owner in the test).
  - `a provider that says failed for a completed payout opens a payout_mismatch`.
  - `an unknown provider status leaves the payout for the next run`.
  - `a second run while one is running is busy and writes nothing`.
  - `two partial runs in a row raise recon.run_degraded`.
  - `runSlot rounds to the next quarter hour in Lagos`.
  - `the recon.run handler runs a manual run`.
  - `nothing in a run posts a journal entry` (count `journal_entries` before and after a run that opens cases).
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/application --filter=@settle/worker`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline, then the forced checkpoint run. Expected: pass.
- [ ] **Step 4:** Commit `feat(recon): reconciliation every 15 minutes and on demand; cases with evidence, never a correction`.

### Task 10: Adjustments: propose, approve, reject, cancel, reverse

**Files:**
- Create: `packages/application/src/recon/adjustments.ts` (+ test, against the real database)
- Modify: `packages/application/src/recon/index.ts`

**Interfaces:**
- Consumes `AdminActor` from `contracts/src/admin.ts` (Task 5). Task 12 produces it from the session.
- `proposeAdjustment(deps: { uow; clock }, a: AdminActor, i: { spec: AdjustmentSpec | { template: "reverse"; of: string }; reconCaseSerial?: string; reason: string }): Promise<Outcome<{ serial: string }>>`.
  - It requires `can(a.role, "adjustments.propose")`.
  - The reason must pass `checkNote`.
  - The amount must not exceed `adjustmentMaxUsd` (`ADJUSTMENT_TOO_LARGE`).
  - Every account the spec names must exist.
  - `reverse` needs an approved adjustment.
  - It appends `adjustment_proposed` to the linked case.
  - It audits `adjustment:propose` (category `REC`, target the serial, after `"{template} {amount}"`).
- `decideAdjustment(deps, a: AdminActor, i: { serial: string; decision: "approve" | "reject"; note: string }): Promise<Outcome<{ status: "approved" | "rejected"; entryId?: string }>>`. One transaction:
  1. `forUpdate(serial)`. It must be `proposed` (`ADJUSTMENT_NOT_PENDING`).
  2. Refuse `ADJUSTMENT_EXPIRED` when the proposal is 7 days old or more. This marks it `cancelled` with note `expired`.
  3. Refuse `ADJUSTMENT_SAME_ADMIN` when `a.adminId === proposed_by`.
  4. It requires `can(a.role, "adjustments.approve")`, with the role **read from the database in this transaction**, not from the session. When `needsOwner` applies, the role must be `owner` (`ADJUSTMENT_NEEDS_OWNER`).
  5. On approve:
     - for `debit_user`, refuse `ADJUSTMENT_INSUFFICIENT` if `balance(user:available) < amount`, read under `lockCashoutProfile`;
     - `ensureAccount` the counterparts;
     - `decide(approved)`, then `ledger.post(adjustmentEntry(...))`, then `decide` sets `entry_id`;
     - if the adjustment is linked to a case, `resolve` that case with `adjustmentId` and append `adjustment_posted`.
  6. Audit `adjustment:approve` or `adjustment:reject`.
- `cancelAdjustment(deps, a, { serial, note })`: the maker only, and only while `proposed`.

- [ ] **Step 1: Write failing tests:**
  - `a proposed credit_user approved by another operations admin posts one balanced entry and resolves its case`.
  - `the maker cannot approve from another session` (same admin id, a different `sessionId`, gives `ADJUSTMENT_SAME_ADMIN`) (Review Focus 3).
  - `an approver demoted to Support is refused` (the session says `operations`, the database says `support`) (Review Focus 3).
  - `$100.00 needs an owner; $99.99 does not`.
  - `debit_user beyond the available balance is refused and posts nothing`.
  - `approving twice posts once` (the second call is `ADJUSTMENT_NOT_PENDING`).
  - `a reversal negates the original and needs its own approval`.
  - `a proposal older than 7 days expires`.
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
  - `packages/persistence/src/migrate.ts`: `ADMIN_LOGIN_ROLE = "settle_admin_login"`, password from `DATABASE_ADMIN_PASSWORD`, created like `settle_app_login` with `in role settle_admin`
  - `packages/persistence/src/migrateCli.ts`
  - `packages/persistence/src/repos/complianceRepo.ts` (`audit` takes the wider row)
  - `packages/ports/src/repos.ts` (`AdminRepo`, `AuditRow`, and `Repos.admin`)
  - `packages/application/src/recovery/unfreeze.ts` (`AuditActor` widened)

**Interfaces:**
- **`0037_admin.sql`:**
  - The role `settle_admin` (NOLOGIN), created as `settle_app` is (tolerating a concurrent creator), then `GRANT settle_app TO settle_admin`.
  - `settle_privileged()`:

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
  - **Grants:**
    - to `settle_admin`: `INSERT` on `config_versions`; all DML on the admin tables except `UPDATE`/`DELETE` on `admin_notes`; `SELECT, INSERT, UPDATE (status, decided_by, decided_at, decision_note, entry_id)` on `adjustments`; `UPDATE (status, escalated_by, escalated_at, resolved_by, resolved_at, resolution_note, adjustment_id)` on `recon_cases`.
    - nothing on the admin tables to `settle_app`.
- **`AuditRow`:** `{ at; actor; action; subjectId; note: string | null; adminId?; category?; target?; before?; after?; requestId?; auth? }`. The CLI keeps passing the old fields.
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
  - `sessionByToken(sha, now)`: it returns only a session that is unrevoked, unexpired and idle for less than 30 minutes, and touches `last_seen_at`;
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
  - `an idle session older than 30 minutes is not found`.
  - `a challenge is used once`.
  - `admin notes are append-only`.
  - `migrate creates settle_admin_login with its password`.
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
- Modify: `packages/ports/src/providers.ts` (`PasskeyVerifier`), `packages/application/src/index.ts`, `tsconfig.depcruise.json` (if packages are listed there)

**Interfaces:**
- **`PasskeyVerifier`:**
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
  - `resolveAdmin(deps, token, now): Promise<AdminActor & { sudoUntil: Date } | null>`. The role and status are read on every request, so a disabled admin's sessions die at once.
  - `startSudo`/`finishSudo(deps, a, i)` set `sudo_at`.
  - `signOut`.
  - `startJoin(deps, token): Promise<Outcome<{ name; role; inviter; challengeId; options }>>`.
  - `finishJoin(deps, { token, challengeId, response, userAgent })`: one transaction that stores the passkey, marks the admin `active`, uses the invite and returns a session token.
  - `startAddPasskey`/`finishAddPasskey` (sudo).
  - `revokePasskey(deps, a, { passkeyId, reason })` (sudo). It refuses `ADMIN_LAST_PASSKEY` when it is the admin's last live passkey.
- **`team.ts`** (all need `team.manage` and sudo, except where noted):
  - `invite(deps, a, { email, name, role, reason })`: creates `admins` with status `invited` and an invite token (32 random bytes, base64url, stored as sha256), and enqueues the `admin_invite` email with link `{ADMIN_ORIGIN}/admin/join?t={token}`.
  - `changeRole(deps, a, { adminId, role, reason })`.
  - `disable(deps, a, { adminId, reason })`: revokes their sessions.
  - Changing the role of, or disabling, the last active Owner is refused with `ADMIN_LAST_OWNER`, checked under a `FOR UPDATE` of every active Owner row.
  - An admin cannot change their own role.
  - Every call audits with category `TEAM`.
- `inviteFromCli(deps, { email, name, role, actor: string, note })` returns the join link without sending email (D29).

- [ ] **Step 1: Write failing tests:**
  - Adapter, against the recorded fixtures: `a recorded registration verifies` and `an assertion without user verification is rejected`.
  - `sign-in with a known passkey makes a session with sudo now`.
  - `an unknown credential, a revoked passkey and a disabled admin all answer ADMIN_SIGNIN_FAILED`.
  - `a counter that goes backwards is refused and alerts`.
  - `a challenge cannot be replayed`.
  - `an invite joins once and expires after 48 hours`.
  - `a session idle 30 minutes is gone; one at 12 hours is gone`.
  - `sudo lapses after 5 minutes`.
  - `the last active owner cannot be demoted or disabled` (Review Focus 5).
  - `an admin's last passkey cannot be revoked` (Review Focus 5).
  - `two owners demoting each other at once leaves one owner` (concurrent).
  - `disabling an admin ends their sessions at the next request`.
  - Conformance: `passkeys conformance` against the fake.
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
  - `packages/config/src/env.ts`: `loadAdminEnv()` with `DATABASE_ADMIN_URL`, `ADMIN_ORIGIN`, `ADMIN_RP_ID`, `ADMIN_API_PORT` (default 4001) and the PII keys (required in staging and production)
  - `apps/api/package.json`
  - `deploy/Caddyfile`, `deploy/compose.yml`, `deploy/compose.production.yml`, `deploy/compose.staging.yml`, `deploy/env/*`
  - `apps/web/next.config.ts`: the `/api/admin/v1/:path*` rewrite to `ADMIN_API_ORIGIN`
  - root `package.json`: `ops:admin:invite`
  - `tools/ops/src/cli.ts` (`runAdminInvite`)

**Interfaces:**
- **`createAdminApp(deps: AdminDeps): Hono`.** The routes are under `/v1`, plus `/healthz`. It reuses `handleError`, `handleNotFound` and `requestLog`. Body limit 64 KB. No CORS: it is same-origin only.
- **`requireAdmin`:**
  - reads `__Host-settle_admin` and calls `resolveAdmin`;
  - a missing or dead session gives `ADMIN_SESSION_EXPIRED`;
  - sets `c.var.admin: AdminActor` with `requestId` = `crypto.randomUUID()`;
  - on POST, PATCH and DELETE it also requires `x-settle-admin: 1` and `Origin === ADMIN_ORIGIN` (`ADMIN_FORBIDDEN`).
- **`requirePerm(p)`:** `ADMIN_FORBIDDEN` with `detail.permission`.
- **`requireSudo`:** `ADMIN_SUDO_REQUIRED` when `now > sudoUntil`.
- **`reasonOf(body)`:** `checkNote`. A missing reason is `ADMIN_REASON_REQUIRED`, and personal data is `ADMIN_REASON_PII` with the checker's message.
- **Auth routes:**
  - `POST /v1/auth/options` and `POST /v1/auth/verify`: these set the cookie `__Host-settle_admin` (HttpOnly, Secure, SameSite=Strict, Path=/, Max-Age 43 200) and are rate-limited per IP to 20 per 15 minutes on bucket `route:admin_signin:ip:{ip}`;
  - `POST /v1/auth/signout`;
  - `GET /v1/me` returns `AdminMe = { id; name; email; role; permissions: AdminPermission[]; sudoUntil: string }`;
  - `POST /v1/sudo/options`, `POST /v1/sudo/verify`;
  - `GET /v1/join/:token`, `POST /v1/join/options`, `POST /v1/join/verify`.
- **Compose:** `PasskeyVerifier` comes from `adapter-webauthn` with `rpId = ADMIN_RP_ID` and `origin = ADMIN_ORIGIN`. The database is `DATABASE_ADMIN_URL`. The notifier is the same email routing as the api. Logging goes through `alertingLogger`.
- **Deployment:**
  - a service `admin-api-{env}`, using the api image with `command: node dist/admin/main.js`;
  - env `DATABASE_ADMIN_URL`, and never `DATABASE_APP_URL`;
  - Caddy blocks `{$PROD_ADMIN_HOST}` and `{$STAGING_ADMIN_HOST}`, each with:
    - `handle_path /api/admin/*` → `admin-api-{env}:4001`
    - `@pages not path /admin* /_next/* /fonts/*` → `redir /admin`
    - everything else → `web-{env}:3000`
    - a 1 MB body limit
  - the main host blocks gain `@admin path /admin* /api/admin/*` → `respond 404`.
- **`pnpm ops:admin:invite <email> --name <name> --role <role> --note <text> --yes`** uses the owner connection and `inviteFromCli`. It prints `join link (48 hours, once): {ADMIN_ORIGIN}/admin/join?t=…` and audits `admin:invite` (category `TEAM`).

- [ ] **Step 1: Write failing tests** (`admin.test.ts` uses the fake verifier):
  - `sign-in sets a host-only strict cookie`.
  - `a POST without x-settle-admin or with a foreign Origin is ADMIN_FORBIDDEN`.
  - `a read-only admin is forbidden a write with detail.permission`.
  - `a write past the sudo window is ADMIN_SUDO_REQUIRED and changes nothing`.
  - `a reason with a phone number is ADMIN_REASON_PII`.
  - `the customer app has no /v1/me admin route and the admin app has no customer routes` (build both apps; `GET /v1/links` on the admin app gives 404).
  - `the admin compose refuses DATABASE_APP_URL without DATABASE_ADMIN_URL`.
  - `ops:admin:invite prints a join link once and audits it`.
  - A Caddyfile test in `deploy/` (if the repo has a Caddy validate step; otherwise `caddy validate` in the runbook check).
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(admin): the admin service, its sessions and passkey routes, and the first-owner invite`.

### Task 14: Admin reads

**Files:**
- Create:
  - `packages/persistence/src/repos/consoleRepo.ts` (+ test)
  - `packages/application/src/admin/reads.ts` (+ test)
  - `apps/api/src/admin/routes/reads.ts` (+ test)
- Modify: `packages/ports/src/repos.ts` (`ConsoleRepo`, `Repos.console`), `apps/api/src/admin/app.ts`

**Interfaces** (every route needs `view`; `/audit` needs `audit.read`):
- **`GET /v1/overview`:** `OverviewView = { users: { total; today }; moneyInToday; cashedOutToday; feesToday; assetConversion: string /* the settle:asset_conversion balance, spec §15.4's monitored metric */; held: { ledger; chain; asOf; runLabel } | null; recon: { critical; warn; info; oldest: Record<severity, string | null> }; loops: Array<{ name; ok; lastAt }>; attention: Array<{ kind: "stuck_payout" | "failed_refund_pending" | "dead_letter" | "adjustment_waiting"; ref; userName; amount; since }> }`.
  - "Today" starts at `lagosDayStart`.
  - `held.chain` comes from the last completed run's observations plus the matching wallets' holder balances. It is null before the first run.
- **`GET /v1/search?q=`:**
  - users by username or display-name prefix;
  - an exact email or phone, which returns the user only and never echoes the contact;
  - receipts, payouts and transfers by serial;
  - payouts by `provider_ref`;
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
- **`GET /v1/journal?kind=&from=&to=&cursor=`:** returns `JournalRow = { entryId; at; kind; label; amount; legs: [debitKey, creditKey]; serial: string | null; userName: string | null; providerRef: string | null }`, newest first.
  - The design's type tabs map to kinds: deposit, cashout (`payout_*`), transfer (`transfer_*`), refund (`payout_release` or `transfer_release` after a failure), fee (`network_cost` and the fee legs), adjustment.
- **`GET /v1/journal/:entryId`:** returns `JournalEntryView = { ...JournalRow; postings: Array<{ accountKey; debit; credit }>; cause; timeline: Array<{ at; label; detail }> }`. The timeline comes from `payout_events` or `transfer_events` and the deposit and receipt rows.
- **Recon:**
  - `GET /v1/recon/runs` returns the last 48 runs;
  - `GET /v1/recon/cases?status=&severity=`;
  - `GET /v1/recon/cases/:serial` returns `ReconCaseView` with its events;
  - `GET /v1/adjustments?status=` returns `AdjustmentView = { serial; template; amount; legs; userName; caseSerial; reason; proposedBy; proposedAt; status; decidedBy; decidedAt; note; needsOwner: boolean; mine: boolean }`.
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
  - `the overview counts today's money in by Lagos day`.
  - `held is null before the first run`.
  - `a not_me case read audits case:read`.
  - `the audit log shows CLI rows as cli actors`.
  - `read-only can read everything but the audit filter by person still works`.
  - `support sees the cases list but no decide action in the view's actions`. Every view carries `actions: string[]` computed by `can`.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(admin): console reads with masked personal data`.

### Task 15: Admin writes: users, reconciliation, adjustments, cases and team

**Files:**
- Create:
  - `packages/application/src/admin/userActions.ts` (+ test)
  - `apps/api/src/admin/routes/users.ts`, `recon.ts`, `cases.ts` and `team.ts` (+ tests)
- Modify: `packages/persistence/src/repos/adminRepo.ts` (+ `unlockCodes`)

**Interfaces** (each route: permission, sudo per D15, reason, and the audit category given):

| Route | Permission | Calls | Audit action (category) |
|---|---|---|---|
| `POST /v1/users/:u/freeze` | `users.freeze` | `setFrozen(now)` | `freeze` (USR) |
| `POST /v1/users/:u/unfreeze` `{reason, release?: string[]}` | `users.unfreeze` | `unfreezeUser`; a refusal is `UNFREEZE_REFUSED` with `detail.lines` joined by `\n` | `unfreeze` (USR) |
| `POST /v1/users/:u/confirm-contacts` `{reason, keep: {snapshotOf} \| "current"}` | `contacts.confirm` | `confirmContacts` | `contacts:confirm` + `unfreeze` (USR) |
| `POST /v1/users/:u/unlock-codes` | `codes.unlock` | `AdminRepo.unlockCodes(userId)`: deletes `rate_events` in `code:contact:{kind}:{value}` for each contact and `stepup:user:{id}` | `codes:unlock` (USR) |
| `POST /v1/users/:u/reprovision` | `wallet.reprovision` | refuses when `walletStatus = ready`; else `outbox.enqueue({ topic: "wallet.provision", key: "wallet.provision:{userId}:{requestId}" })` | `wallet:reprovision` (USR) |
| `POST /v1/users/:u/notes` `{text}` | `notes.add` (no sudo) | `insertNote`; the text passes `checkNote` | `note:add` (USR) |
| `POST /v1/users/:u/reveal` `{field: "email" \| "phone" \| "bank:{id}", reason}` | `pii.reveal` | audit **first**, then answer `{ value }`; 20 per admin per hour (`route:admin_reveal:{adminId}`) | `pii:reveal:{field}` (PII) |
| `POST /v1/recon/run` | `recon.resolve` | `startRun` with trigger `manual` is done by the worker; the route enqueues `recon.run`, answers `{ runId }` and `RECON_RUNNING` while one runs | `recon:run` (REC) |
| `POST /v1/recon/cases/:serial/resolve` | `recon.resolve` | `resolve` | `recon:resolve` (REC) |
| `POST /v1/recon/cases/:serial/escalate` | `recon.escalate` (no sudo) | `escalate`, and logs `recon.case_escalated` (an alert when critical) | `recon:escalate` (REC) |
| `POST /v1/adjustments`, `/:serial/approve`, `/:serial/reject`, `/:serial/cancel` | as Task 10 | Task 10 | Task 10 |
| `POST /v1/cases/:id/close` | `cases.decide` | refuses `not_me` as the CLI does | `case:close` (CASE) |
| `POST /v1/cases/:id/decide` `{checkId, decision, reason}` | `cases.decide` | `settleCheck` | `kyc:decide` (CASE) |
| `POST /v1/recoveries/:attemptId/release` | `cases.decide` | `releaseRecovery` | `recovery:release` (CASE) |
| `POST /v1/team/invites`, `PATCH /v1/team/:id`, `POST /v1/team/:id/disable` | `team.manage` | Task 12 | (TEAM) |
| `POST /v1/passkeys/options`, `/verify`, `DELETE /v1/passkeys/:id` | `passkeys.own` | Task 12 | `passkey:add` / `passkey:revoke` (TEAM) |

- `actorOf(a: AdminActor): string` gives `admin:{adminId}`, and the audit row also gets `admin_id`, `request_id` and `auth` (the passkey kind of the session).

- [ ] **Step 1: Write failing tests:**
  - `freeze stops a confirm and still lets the user sign in` (customer api, against the same database).
  - `unfreeze through the console runs the chain check and refuses a live chain with its lines`.
  - `only an owner may confirm contacts`.
  - `reveal writes its audit row before answering, and a failed audit reveals nothing`.
  - `the 21st reveal in an hour is RATE_LIMITED`.
  - `unlock-codes lets a locked-out contact request a code at once`.
  - `reprovision on a ready wallet is refused`.
  - `run now while a run is running is RECON_RUNNING`.
  - `support can escalate but not resolve`.
  - `case close refuses a not_me case`.
  - `every write route writes exactly one audit row with admin_id and request_id` (a table-driven test over the route list).
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(admin): user, reconciliation, case and team actions, each audited`.

### Task 16: Fees, limits and flags from the console

**Files:**
- Create: `packages/application/src/config/setConfig.ts` (+ test), `apps/api/src/admin/routes/config.ts` (+ test)
- Modify:
  - `packages/application/src/config/index.ts`
  - `packages/ports/src/repos.ts` and `packages/persistence/src/repos/configRepo.ts` (`history`, `pendingScheduled`)
  - `tools/config/src/cli.ts` (`runSet` calls `setConfig`; its tests stay green)

**Interfaces:**
- `ConfigRepo.history(kind, limit): Promise<Array<Versioned<unknown> & { effectiveFrom; actor; reason; createdAt }>>`.
- `ConfigRepo.pendingScheduled(kind, now): Promise<{ version; effectiveFrom } | null>`: the highest version with `effective_from > now` that is still the highest version of its kind.
- `setConfig(deps: { uow; clock }, i: { kind; value: unknown; effectiveFrom: Date; actor: string; reason: string; audit?: AuditRow-extras }): Promise<Outcome<{ version: number; before: number | null }>>`, in one transaction:
  - `CONFIG_SHAPES` parse, else `CONFIG_INVALID` with the issue paths in `detail.issues`;
  - the cross-kind `limitsConflictWithRisk` check, moved from the CLI;
  - `CONFIG_UNCHANGED` when the value deep-equals the effective one;
  - `CONFIG_SCHEDULE_PENDING` when `pendingScheduled` is not null (D19);
  - `effectiveFrom` from 60 s in the past to 90 days ahead;
  - `insert`;
  - an `ops_audit` row `config:{kind}` with category `FEE` or `FLG`, `before` and `after` as the changed keys rendered with `CONFIG_EDITABLE` units, and `target` as the key labels.
- `cancelScheduled(deps, i: { kind; actor; reason })` inserts a version whose value is the version in effect now and whose `effectiveFrom` is now. It audits `config:{kind}:cancel-scheduled`.
- **Routes:**
  - `POST /v1/config/:kind` `{ value, effectiveFrom: "now" | ISO, reason, confirm: "CONFIRM" }`. It needs `config.fees` (or `config.flags` for `feature_flags`), sudo, and `confirm === "CONFIRM"` (`CONFIG_CONFIRM_REQUIRED`).
  - `POST /v1/config/:kind/cancel-scheduled`.
  - `POST /v1/flags/:key/kill` `{ on: boolean, reason }`. It needs `config.kill` and sudo, and no CONFIRM. Only for `payoutsPaused` and `sendsPaused`. It writes a `feature_flags` version changing that one key, effective now.

- [ ] **Step 1: Write failing tests:**
  - `a change to a kind with a pending scheduled version is refused` (Review Focus 4).
  - `cancelling a scheduled change makes the current value win at the scheduled time` (`effective` at the scheduled time equals the pre-schedule value).
  - `a limit change that breaks minCashoutUsd is refused with the cross-kind message`.
  - `an unchanged value is CONFIG_UNCHANGED`.
  - `a time 91 days ahead is refused`.
  - `the kill switch writes one version changing only that key, without CONFIRM`.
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
  - `apps/web/lib/admin/api.ts`, `passkey.ts`, `copy.ts` and `format.ts` (+ tests)
  - `apps/web/components/admin/` (`Table`, `Drawer`, `ConfirmInPlace`, `SudoLine`, `Chip`, `Sev`, `Masked`, `EmptyRow`, `ErrorBanner`)
- Modify: `apps/web/middleware.ts` (matcher adds `/admin/:path*`; on `/admin` paths other than `/admin/signin` and `/admin/join`, no `__Host-settle_admin` cookie redirects to `/admin/signin`), `apps/web/package.json` (`@simplewebauthn/browser`)

**Interfaces:**
- `adminApi<T>(path, init?)` fetches `/api/admin/v1{path}` with `credentials: "include"`, and `x-settle-admin: 1` on writes. It throws `ApiError` (reused).
  - On `ADMIN_SESSION_EXPIRED` it sends the browser to `/admin/signin?expired=1`.
  - On `ADMIN_SUDO_REQUIRED` the calling confirm shows `SudoLine` and retries after `finishSudo`.
- `passkeySignIn()`, `passkeyJoin(token)`, `passkeySudo()` and `passkeyAdd(name)` wrap `startAuthentication` and `startRegistration` from `@simplewebauthn/browser`.
- `ConfirmInPlace` follows the design's `confirmBlock`:
  - title, why, and an optional extra;
  - "Reason, saved to the audit log" (required; the empty-reason error is "Add a reason. Every change in the console says why.");
  - the button, "Cancel", and "Logged as {name}, {role}".
  - It never opens a modal.
- Copy comes from Task 1's drawing. Money uses the tabular figures and the `bigAmt` look. Times are WAT.

- [ ] **Step 1: Write failing tests:**
  - Unit: `format renders micro-USD as $1,648.50 and negative as −$12.40`.
  - Unit: `a role without a permission sees no button for it`.
  - Unit: `the empty-reason error copy matches the design`.
  - e2e `apps/web/e2e/admin/signin.spec.ts`, using a Chromium virtual authenticator (`WebAuthn.addVirtualAuthenticator`, `ctap2`, `hasUserVerification: true`, `isUserVerified: true`). The setup runs `ops:admin:invite` and the test opens the join link:
    - `an invited owner joins with a passkey, signs out and signs back in`;
    - `the main host path /admin is not served` (against Caddy in the external-stack run only; skipped locally).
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
- A case drawer with `cleared_at` shows the Task 1 cleared line.
- `not_me` case drawers show the chain lines verbatim. "Confirm contacts" shows only for an Owner.

- [ ] **Step 1: Write failing e2e tests.** The fake chain is set through a new fake-only test route `POST /v1/_test/chain/balance` on the customer api, which follows the existing test-route rules. "Run now" is pressed twice:
  - `a shortfall seen twice shows as a critical case; ops proposes debit_user; a second admin approves; the case resolves and the user's balance drops`.
  - `the maker sees no approve button on their own proposal`.
  - `an escalation by support shows on the case history`.
  - `a not_me case refused for a live chain shows the lines and an owner confirms contacts`.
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
  - builds rows from `CONFIG_EDITABLE` and `/v1/config`;
  - the form is the design's "Schedule a change": a new value, "Now" or a date and time in WAT, a reason, and an impact line;
  - the impact line is computed from `/v1/config` alone, for example "Applies to quotes created after {when}. Quotes already shown keep {old} until they expire ({quoteTtlSeconds} s)." The design's revenue estimates are not shown: there is no volume read model;
  - review and CONFIRM;
  - "Scheduled changes" with Cancel;
  - per-key history.
- **Flags:** On/Off with a review and CONFIRM step. Kill-switch rows have their own section, with a reason and the sudo line only.
- **Audit:** search, a person filter, area tabs (`USR`, `REC`, `FEE`, `FLG`, `TEAM`, `CASE`, `PII`) and an expandable row (Before / After / Reason / Who / Request).
- **Team:** the members table, "Invite admin" (Owner), role change and disable, each a confirm in place, and the permission matrix rendered from `ADMIN_PERMISSIONS`.
- **Passkeys:** the admin's own list, add and revoke.

- [ ] **Step 1: Write failing e2e tests:**
  - `operations schedules a cash-out fee change, cannot schedule a second, cancels it, and the audit shows all three`.
  - `pausing payouts needs a reason but no typing and shows the console banner`. The design's kill banner: "Payouts are paused for everyone."
  - `support sees fees read-only with the design's no-permission note`.
  - `an owner invites an operations admin who joins with a passkey`.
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
  - `docs/runbooks/compliance.md`: §§4–6 use the console or `ops:confirm-contacts` in place of the hand-written SQL repair; the `case:close`/`kyc:decide`/`unfreeze` sections name the console first and the CLI as the fallback
  - `docs/runbooks/server.md` and `docs/runbooks/deploy.md`: the admin host, the `admin-api` container, the new env keys and the Sentry alert rule
  - `docs/superpowers/plans/2026-11-16-settle-v2-roadmap.md`: row 6 **Done**, plus Phase 6 notes
  - `apps/worker/src/compose.test.ts` and `apps/api/src/admin/compose.test.ts`

**Interfaces:**
- **ADR 0014** records D1–D29 that change architecture: on-chain truth, two-run persistence, no auto-fix, templates and the journal guard, the separate admin service and role, passkeys only, the one audit log, global-only flags, and the schedule-pending rule.
- **`reconciliation.md`:**
  - what each case kind means, and its first check (for example, for `wallet_shortfall`: look up the wallet's in-flight payouts and transfers, then the provider balance in the evidence);
  - which template fixes which kind;
  - what to do when runs go `partial`;
  - "never post an adjustment to make a case go away: the case closes when the cause is known".
- **`admin.md`:**
  - the first Owner (`ops:admin:invite`);
  - roles;
  - a lost passkey;
  - a disabled admin;
  - the last Owner lost;
  - rotating `DATABASE_ADMIN_PASSWORD`;
  - what a reveal is for;
  - FOUNDER actions: DNS for the admin hosts (D28) and the Sentry alert rule (D25).

- [ ] **Step 1: Write failing tests:**
  - `the worker composes the recon and monitors loops with the real observer and offramp in real mode`.
  - `the admin compose wires the webauthn adapter with ADMIN_RP_ID and ADMIN_ORIGIN`.
  - `the customer api env schema has no admin database key` (a guard that `loadEnv` refuses `DATABASE_ADMIN_URL`, so it can't be put on the wrong container by mistake).
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement and write the documents. Run the forced full pipeline, all e2e and `pnpm depcruise`. Expected: pass.
- [ ] **Step 4:** Commit `docs: reconciliation and admin ADR, runbooks and roadmap`.
- [ ] **Step 5 (founder, on staging):**
  - Add the DNS record (D28).
  - Run `ops:admin:invite` for yourself, join with a passkey, and invite a second admin.
  - Run one reconciliation by hand. Confirm the Overview's "Money held, ledger against chain" matches the staging wallets.
  - Set the Sentry rule for `alert:true` (D25).

---

## Checked 2026-12-10 against p6-recon-admin 4135a92

1. **Migrations:** the highest is `0034_owner_only_release.sql`. This plan adds `0035_config_recon.sql`, `0036_recon.sql` and `0037_admin.sql`.
2. **Ledger:** `JournalKind` already has `adjustment` and `opening_balance`. `ledger_accounts_kind_check` was last replaced in `0015`. Holders are credited at payout `complete`, `sent` and `late_sent`, and at transfer `sent`. That is why in-flight netting (D3) counts payouts from `funding` onward, and sends only for their fee once `sent`.
3. **Config:** `ConfigRepo.effective` picks the **highest version** with `effective_from ≤ at`, which is why D19 has the schedule-pending rule. `config_versions` is insert-only for the owner today. `limitsConflictWithRisk` lives in contracts, and `tools/config` calls it inline.
4. **Flags:** `featureFlagsShape` is eight global booleans, with no targeting. The design's flag keys (`payouts.enabled` and the others) do not exist. The kill switches are `payoutsPaused` and `sendsPaused`.
5. **Audit:** `ops_audit(id, at, actor, action, subject_id, note)` is append-only for everyone (0027). `unfreeze*` rows are owner-only (0034). The CLI writes `ops-cli:{user}`, and some commands write raw SQL inserts (`id:release`, `recovery:reset-bank`), which keep working with the new nullable columns.
6. **Locks:** `lockCashoutProfile` is `FOR NO KEY UPDATE` (b2e3bf3). `lockUser` is `FOR UPDATE` and is taken by `replaceContact` and `restoreContacts` after `lockCashoutProfile` in `completeRecovery` and `notMe`. Sign-in holds `FOR SHARE` (`identityRepo.findUserIdByContact`).
7. **m6:** `tools/ops/src/cli.ts` `runUnfreeze`'s dry run audits only when `printChain` returns true (the chain is non-empty), but `chainOf` has already opened every change through `contactChangesOf`.
8. **Alerting:** `createLogger` sends to the reporter only when an `err` is passed, so the error-level "alert" events of Phases 3–5 never reach Sentry. `ErrorReporter` has only `capture`.
9. **Chain reads:** `ChainObserver` has `head`, `transfersInTx`, `txReceipt` and `transfersTo`, and no balance read. `TOKENS` enables Base USDC only. `MAX_ADDRESSES = 50`.
10. **Admin:** the repo has no admin identity, admin routes or admin web at all. Caddy serves two hosts (`PROD_HOST`, `STAGING_HOST`), with `/api/*` going to the api and everything else to web. The migrator creates `settle_app_login` only.
11. **Webhook history:** no `/webhook/history` client exists, and webhooks are hints only (D27).
