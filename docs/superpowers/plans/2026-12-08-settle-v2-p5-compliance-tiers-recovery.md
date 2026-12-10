# Settle V2 Phase 5: Compliance, Tiers and Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Where this file lives.** `docs/superpowers/plans/2026-12-08-settle-v2-p5-compliance-tiers-recovery.md`, on branch `p5-compliance`, cut from `p4-people` at `7dc3445` (Phase 4 complete). It was re-checked against that code on 2026-12-08; see the note at the end.

**Goal:** A signed-in user can:
- raise their limits to Tier 2 with a NIN that matches their bank name and a BVN that belongs to the same person
- raise them to Tier 3 with an ID document, a selfie and an address
- see their limits and what each tier unlocks

A person who has lost their phone or email can:
- get back in with their bank account plus a BVN, NIN or photo ID
- set a new contact, after which money waits 24 hours before it can leave

The old contact can press "It wasn't me". That undoes the change, signs out every device and freezes money out until Settle has looked.

People are screened at every tier raise, and every outside check fails closed.

**Architecture:** Same modular monolith (ports and adapters, double-entry ledger, Postgres outbox). Phase 5 posts nothing to the ledger.
- **New port:** `KycProvider`.
- **Extended port:** `ScreeningProvider` gains `screenPerson`.
- **New port:** `SanctionsListSource` (Task 7c). `KycProvider` gains `confirmId` (Task 7b).
- **New module:** `packages/application/src/compliance/`, which holds tier verification, compliance cases and the limits read model.
- **New module:** `packages/application/src/recovery/`, which holds recovery attempts, contact changes, "It wasn't me" and freezing.
- **Every port gets a fake and an "unconfigured" adapter that answers `unknown`.** The real vendor adapter is built in this phase, as the last task (Task 15). Until its keys are on the server, `PROVIDERS=real` raises no tier, and recovery offers only the photo route, which waits for a person.

**Founder decisions (2026-12-08):**
- **KYC vendor: Dojah** (decided, overriding spec §16's "to choose").
  - Why: one Nigerian account covers NIN lookup, BVN confirmation (Validate BVN; full BVN lookup is no longer sold to new API customers), ID document plus selfie, and AML/PEP person screening, with pay-as-you-go pricing.
  - So one adapter serves both `KycProvider` and `ScreeningProvider.screenPerson`.
  - It stays behind the ports, with fakes, so it can be swapped by writing one adapter.
  - Task 15 builds it. Only its live smoke step waits for the founder's account and keys.
- **No ID up to the Tier 1 limits** (D20).
  - V1 had no KYC at all, and V2 must not add friction below the line.
  - Tier 1 is sign-up with a bank-name check only.
  - Identity is asked for only at the moment a user goes past Tier 1, or wants a Tier 2-only feature. It is never asked at sign-up and never gates Home.
  - Receiving is never blocked by missing KYC.

**Tech Stack:** As Phase 4. One new dependency, for multipart upload parsing in `apps/api`: Hono's built-in `c.req.parseBody()`. If it suffices, nothing is added.

**Spec:** [docs/superpowers/specs/2026-11-16-settle-v2-build-design.md](../specs/2026-11-16-settle-v2-build-design.md): §5.2 (`KycProvider`, `ScreeningProvider`), §8 (kill switches), §9 (step-up, recovery, PII), §10 (limit tiers per direction), §16 (KYC provider pending). Also read:
- [roadmap row 5](2026-11-16-settle-v2-roadmap.md)
- [docs/v2/vision.md](../../v2/vision.md) 2026-11-16 decisions: tiered limits, account recovery
- [docs/v2/design/settle-app.html](../../v2/design/settle-app.html):
  - `recover.start`, `recover.bank`, `recover.id`, `recover.photo`, `recover.contact`, `recover.held`, `recover.notice`, `recover.notme`
  - `settings.verify`, `settings.verified`, `settings.limits`, `settings.recovery`
- [docs/v2/design/settle-comms.html](../../v2/design/settle-comms.html): the `limit` and `verified` emails, and the Security group
- ADRs 0005 (sessions and step-up) and 0009 (field encryption)

## Decisions made for this phase (controller calls; the founder can overturn them)

| # | Decision | Why | Cost if wrong |
|---|---|---|---|
| D1 | **`KycProvider`** (in `packages/ports/src/providers.ts`):<br>• `lookupId({ kind: "bvn" \| "nin", number }) → Outcome<{ name: PersonName; dob: string \| null }>`. `dob` is `yyyy-mm-dd` or null: the adapter normalises whatever format the vendor sends, because `confirmId` sends it on.<br>• **`confirmId({ kind: "bvn"; number: string; name: PersonName; dob: string \| null }) → Outcome<IdConfirmation>`** (amendment 2026-12-08). It asks whether this name and date of birth belong to the number, and it never returns the record. `rejected("NOT_FOUND")` means the number does not exist.<br>&nbsp;&nbsp;– `IdConfirmation = { firstName: FieldMatch; lastName: FieldMatch; dob: FieldMatch \| null }`<br>&nbsp;&nbsp;– `FieldMatch = { match: boolean; confidence: number \| null }`. Confidence runs from 0 to 100. `dob` is null when we sent none or none came back.<br>• `submitDocument({ ref, front, back?, selfie }) → Outcome<{ providerRef }>`<br>• `documentResult(providerRef) → Outcome<{ status: "pending" \| "approved" \| "rejected" \| "review"; name: PersonName \| null }>`<br>• `KycManifest = { provider; idKinds: Array<"bvn" \| "nin">; confirmKinds: Array<"bvn">; documents: boolean }`.<br>&nbsp;&nbsp;– `idKinds` lists the kinds `lookupId` can answer. Dojah: `["nin"]`, because full BVN lookup is no longer sold to new API customers.<br>&nbsp;&nbsp;– `confirmKinds` lists the kinds `confirmId` can answer. Dojah: `["bvn"]`.<br><br>`PersonName = { first: string; middle: string \| null; last: string }`, `IdConfirmation` and `FieldMatch` are defined in `contracts/src/api.ts`, and ports and domain import them from there. A document check is asynchronous, so the worker polls it.<br>• `ref` is our pre-generated `identity_checks.id`. The check row is inserted only after an `ok` (pre-flight C15).<br>• Both the name match and the verdict on an `IdConfirmation` are ours: `namesMatch` (D3) and `confirmVerdict` (Task 7b). | Spec §5.2 names `verifyBvn`/`verifyNin`/`verifyDocument`. Those are the same operations, split so that the provider only returns facts and **the name match is ours** (domain, testable, vendor-independent). Validate BVN is the only BVN check still sold over the API. It answers per-field matches and never returns the record, so the NIN supplies the name and date of birth. | Renaming is mechanical. |
| D2 | **`ScreeningProvider.screenPerson({ name: PersonName; dob: string \| null; country: "NG" }) → Outcome<{ result: "clear" \| "review" \| "blocked" }>`**, added next to Phase 4's `screenAddress`. The unconfigured adapter answers `unknown`, and the fake reads a list from the fake store.<br>• **`screenAddress` is answered from our own copy of the US Treasury SDN list, with no vendor** (amendment 2026-12-08, Task 7c):<br>&nbsp;&nbsp;– on the list → `blocked`<br>&nbsp;&nbsp;– not on the list → `clear`<br>&nbsp;&nbsp;– list empty, or last confirmed against the source more than 48 h ago → `unknown`, which fails closed. The age is measured on the database clock only (R7).<br>&nbsp;&nbsp;– a worker job refreshes the copy every hour<br>&nbsp;&nbsp;– any 40-hex-digit EVM address, with or without `0x`, is stored as `0x` plus lowercase (R8)<br>• In real mode the composition joins two halves: `screenPerson` from the KYC vendor (unconfigured until its keys are set) and `screenAddress` from the list. Fake mode keeps `createFakeScreening` for both. | Spec §5.2: extend the existing port rather than duplicate it. The free vendor sanctions API is gone, and its on-chain list has been frozen since 2026-03-18 and misses 45 of 127 current OFAC EVM addresses. The Treasury file is free, public domain and covers EVM, Tron and Solana. | If the list job breaks, withdrawals are refused until someone fixes it. Worker health goes red about 45 h before that happens. |
| D3 | **Name match is a domain rule.** `namesMatch(id: PersonName, bankName: string) → "match" \| "mismatch"`:<br>• Normalise: case, diacritics and punctuation removed; tokens split on spaces and hyphens.<br>• It is a **match** when the ID's first and last names both appear among the bank name's tokens, in any order.<br>• Anything else, including a bank name of one token, is a **mismatch**. | Nigerian bank names are often "SURNAME FIRST MIDDLE". Order-free token matching handles that without fuzzy scoring we can't explain. | A mismatch sends people to the document route, which ends with a person. |
| D4 | **Tier rules.**<br>• Tier 2 = a NIN whose name matches the bank name (D3), **and** a BVN that `confirmId` confirms belongs to that NIN's person (`confirmVerdict` = `match`), **and** person screening `clear`. With `tier2RequiresBvn` off, the NIN alone is enough (D20).<br>• A BVN that matches only partly or below `bvnMinConfidence` never fails on spelling alone. It opens an `id_review` case, the tier stays where it is, and the user sees the in-review copy below.<br>• A BVN that is not found, or confirms as another person (`no_match`), is final: the try is counted, person screening is not run and no case opens (R1, R5).<br>• Tier 3 = Tier 2 with every Tier 2 ID on file, **and** an approved document whose name matches the bank name, **and** an address on file.<br>• A Tier 3 document approved while a required Tier 2 ID is missing is still recorded as approved, but the tier stays at 2. Verifying the missing ID later raises the tier to 3, because `tierFor` is fed `ComplianceRepo.hasApprovedTier3Document` (R3).<br>• Screening `review` or `blocked` never raises the tier. It opens a `compliance_case` and shows "We need a little longer to check. We'll email you within a day."<br>• Ops clears a person-screen review with `ops kyc:decide <checkId> approve` (D14), which applies Tier 2 in one audited transaction. While the user has an open `person_screen`, `document_review` or `id_review` case, a new try is refused with `VERIFICATION_IN_REVIEW` (409) and spends nothing (pre-flight C9).<br>• The tier is always computed by the domain rule `tierFor` (Task 3), never hard-coded at call sites (pre-flight C21).<br>• `unknown` from any provider raises nothing, records nothing, and says "We couldn't check right now. Try again in a few minutes."<br>• `VERIFICATION_UNAVAILABLE` carries `detail.kind` (`"nin"` or `"bvn"`), naming the step that failed. A person-screen `unknown` carries no `detail.kind` (R6).<br>• When a step is switched off (the provider cannot answer that kind), the answer promises no retry: "We can't check this right now. Your balance is safe." (R6). | Vision tiers. Every outside check fails closed (as Phase 4 D10). | — |
| D5 | **One ID, one account.**<br>• `verified_ids(kind, number_bidx)` is the primary key, with `user_id`.<br>• A BVN or NIN already verified for another user is refused with `ID_IN_USE`: "This number is already verified on another Settle account."<br>• Tier 2 claims the NIN and the BVN in one transaction. If either is taken, the answer is `ID_IN_USE`, and neither number is claimed or stored.<br>• Numbers are stored sealed with a blind index (ADR 0009), never in logs. The provider's returned name and date of birth are **not stored**: they are used for the match and the screen, then dropped. We store that it matched, and the number. | Design `settings.verify`: "What we keep: the number, encrypted, and that it matched." It also stops one identity from lifting many accounts. | A real shared-ID case (rare) goes to support. |
| D6 | **Lookups cost money, so they are rate-limited**: 3 ID tries per user per Lagos day across Tier 2 and recovery (a Tier 2 try is the NIN lookup and its BVN confirmation together), and 20 per IP per hour (the `route:kyc:ip:{ip}` bucket, shared by the verify routes and the recovery identity and document routes, Task 10). Behind it, every ID provider call, answered or not, spends one of `ID_CALLS_PER_DAY = 10` per user per rolling 24 h. Document submissions are limited to 3 per user per day. Beyond that the answer is `RATE_LIMITED`, **except inside recovery**: a recovery attempt whose resolved user has hit the daily cap answers `RECOVERY_NO_MATCH` and runs no lookup, exactly like a non-match, so the cap never reveals that an account exists (controller ruling, 2026-12-08). The per-IP limit still answers `RATE_LIMITED` (it reveals nothing about the account).<br>• Inside recovery, apart from that cap, **`lookupId` runs on every NIN identity try before any user-dependent branch** (a BVN try makes no call for any user, D11/R10), null user and already-verified users included, so `VERIFICATION_UNAVAILABLE` during an outage never depends on whether the account exists. Cost is bounded by 3 tries per attempt and the per-IP cap. A recovery document submission by a user at the daily document cap answers the same "sent" answer and submits nothing (pre-flight C8).<br>• The ID try count is the number of `identity_checks` rows with `kind in (bvn, nin)` and `pair_check_id IS NULL` across purposes `tier2` and `recovery`.<br>&nbsp;&nbsp;– A Tier 2 BVN row always carries its NIN row's id, so it never counts as a try. A Tier 2 try that fails before any call (a held number that differs, R4) writes only a NIN row, which counts.<br>&nbsp;&nbsp;– A recovery try writes one unpaired row of the kind given, so a recovery BVN try counts too (R10).<br>• The call budget is the `consumeRate` bucket `kyc:calls:{userId}` (limit `ID_CALLS_PER_DAY`, window 24 h, never refunded).<br>&nbsp;&nbsp;– A Tier 2 try spends one event per call it will make (two with a BVN), all before its first call. A recovery NIN try spends one event before its lookup.<br>&nbsp;&nbsp;– A refused event is `RATE_LIMITED` with no call, and the copy is its own, because the window is a rolling 24 h and no try may have been used: "You've reached the most checks we can run for you in a day. Try again in 24 hours. Your balance and limits are unchanged. Getting paid is never paused by a limit."<br>&nbsp;&nbsp;– It bounds the paid calls of tries that end `unknown` and write no row.<br>• The Task 5 in-flight guard (`kyc:lookup:{userId}`) now holds `LOOKUP_GUARD_MS = 60_000`, longer than a try's three 10 s deadlines (`lookupId`, `confirmId`, `screenPerson`) plus database time. In recovery a refusal by the guard, the try cap or the call budget is a counted failed try that answers `RECOVERY_NO_MATCH`, and an attempt with no user takes the guard on `kyc:lookup:attempt:{attemptId}` (Task 8).<br>• The document count is `kind = document` (pre-flight C23).<br><br>**Mechanism:** the per-user daily counts are row counts of `identity_checks` since `lagosDayStart(now)` (the pattern of the requests cap, `countRequestsTo` in `links.ts`). An `unknown` answer writes no row, so it spends no try by construction (its calls still spend the `kyc:calls` budget). The per-IP limits use `consumeRate` buckets (`route:kyc:ip:{ip}`), as `limitByIp` does. | Cost and enumeration. | Config later if needed. |
| D7 | **Tier 3 address** is declared, not proven:<br>• `{ line1, line2?, city, state, country: "NG" }`, stored sealed as one JSON value (`users_kyc.address_sealed`).<br>• No proof-of-address document at launch (founder decision, 2026-12-08). | Vision says "ID document and address". Proof-of-address checks are a vendor and ops burden with no launch requirement behind them. | Add a document kind later. Tier 3 users would be asked once. |
| D8 | **Limits across directions.**<br>• **Money out** (cash-out, send and withdraw together) keeps the Phase 3/4 rules unchanged: per transaction and per Lagos day.<br>• **Money in is never refused** (design: "Getting paid is never paused by a limit"). Each tier gains `inDailyUsd`, a **review threshold**. When a user's received total for the Lagos day first exceeds it, a `compliance_case` of kind `receive_over_threshold` opens, once per user per day. Nothing else happens.<br>• Seeded in a new `limit_tiers` version: `inDailyUsd` T1 `"1000.00"`, T2 `"10000.00"`, T3 `"50000.00"` (founder approved, 2026-12-08). The existing out values are copied unchanged. | Spec §10 says "per direction". On-chain receipts cannot be refused, so the in direction is a monitor, not a gate. | Values are config. |
| D9 | **Frozen accounts.**<br>• `users.frozen_at timestamptz NULL`.<br>• `CashoutProfile` gains `frozenAt`.<br>• A new domain function, `moneyOutBlock(profile, now) → null \| { code: "ACCOUNT_FROZEN" } \| { code: "MONEY_OUT_LOCKED"; unlockAt: Date \| null }` (`unlockAt` is null when the lock time is not a valid date; Task 7), **replaces** the inline lock checks in `payouts/confirm.ts` and `transfers/confirm.ts`, and in both quote/options reads. Frozen wins.<br>• Receiving, signing in and reading still work.<br>• Only the ops CLI `pnpm ops:unfreeze` clears a freeze until the Phase 6 console. This is enforced in the database: the app role cannot set `frozen_at` back to NULL or lower `money_out_locked_until` (`users_money_out_guard`); only the ops CLI, connecting as the table owner, can. | Design `recover.notme`: "Nothing can leave." One shared check means the next money-out flow can't forget it. | — |
| D10 | **Recovery attempt** (`recovery_attempts`):<br>• Started by an unauthenticated person. Held in an httpOnly cookie `settle_recovery` holding an opaque token (stored as sha256). It lasts 30 minutes.<br>• Steps:<br>&nbsp;&nbsp;1. **bank**: bank code and account number. The bank is re-resolved with `BankDirectory` and the name kept.<br>&nbsp;&nbsp;2. **identity**: a NIN, a BVN the user already verified, **or** a document.<br>&nbsp;&nbsp;3. **contact**: a new contact plus a code sent to it.<br>• **The bank step never says whether the account is on Settle.** The attempt resolves the user silently. Every failure up to the identity step answers the same: "We couldn't match these details to a Settle account." (`RECOVERY_NO_MATCH`).<br>• Bank accounts shared by more than one user count as no match.<br>• An attempt allows 3 identity tries, then dies. | Spec §9. Revealing at step 1 would let anyone holding an account number learn that its owner uses Settle. **The prototype's step-1 refusal moves to step 2** (Task 11). | Someone who mistypes the account number learns it one step later. |
| D11 | **Identity in recovery.**<br>• If the user already has a verified ID of that kind, the number's blind index **must equal** it (`ComplianceRepo.idNumberMatches` answers `match`; never compare plaintext, and `getKyc` is ops-only).<br>• A user may prove identity with **either ID kind they already hold**, compared by blind index against the stored number (`idNumberMatches`). The comparison needs no provider call. So a BVN-only Tier 2 user keeps the strong path.<br>• **The NIN lookup and name path is only for a user with no stored ID.** The looked-up name must `namesMatch` the bank name of the account given in step 1. That account must be `verified` and belong to the user.<br>• Per kind, for every user alike, so nothing reveals the account:<br>&nbsp;&nbsp;– A kind other than `nin` or `bvn` is `VALIDATION` before the attempt's user is read.<br>&nbsp;&nbsp;– A **BVN** try never calls the provider. It passes only when the user holds a verified BVN and `idNumberMatches` answers `match`. Anything else is a failed try.<br>&nbsp;&nbsp;– A **NIN** try with `"nin" ∉ kyc.manifest.idKinds` is `VERIFICATION_UNAVAILABLE` (`detail.kind` "nin") before the user is read, with no try spent and no call. Otherwise `lookupId` runs first on every NIN try (pre-flight C8). Then a user holding a NIN passes only on `match`, a user with no stored ID passes on `namesMatch`, and a user holding only a BVN fails the try.<br>• Recovery never raises a tier. A document route leaves the attempt `awaiting_review` until the document result is approved; then the worker completes it.<br>• A recovery document's name is matched only against the step-1 account's name. If the attempt has no user, or its account is not one verified account of that user, the poll rejects the check automatically, and it never completes (pre-flight C7). | Spec §9: "Re-verify the bank account plus an identity check." | — |
| D12 | **Completing recovery** is one transaction:<br>0. Take the user-row lock first, then read the old-contacts snapshot (`replaceContact` and `restoreContacts` take that lock themselves).
1. Insert a `contact_changes` row (old contacts as a sealed snapshot, the new contact sealed and by blind index, `not_me_token_sha256`, `hold_until`).<br>2. Replace the user's contact of that kind; the other kind is untouched.<br>3. Set `money_out_locked_until = max(existing, now + recoveryHoldSeconds)` (`extendMoneyOutLock`).<br>4. Revoke **every** session (`revokeAllSessions`), **after** the contact change.<br>5. Enqueue `contact_changed` to each **old** contact, and `recovery_complete` to the new one.<br><br>Then:<br>• Immediate route: the person is signed in on a fresh session.<br>• Document route: they get the `recovery_complete` message and sign in themselves.<br>• `completeRecovery` advances only from step `awaiting_review` (or from `verify` on the immediate route), via `advanceAttempt(id, fromStep, ...)`. A document approved while the attempt is still at `contact` only marks the check approved; `recoveryVerify` then completes at once (pre-flight C6). | Spec §9 and the `recover.held` design. | — |
| D13 | **"It wasn't me."**<br>• The link is `https://settleme.cash/not-me?t={token}`. **The token is derived, not stored:** `token = base64url(HMAC-SHA256(NOT_ME_TOKEN_SECRET, contact_change_id))` (a 32-byte server secret in env, never logged). The outbox payload carries only the contact change id, as every payload does; the mail handler derives the token when it sends. The row stores `not_me_token_sha256` for lookup (controller ruling, 2026-12-08: keeps tokens out of the outbox table). It is valid for `notMeTokenTtlSeconds` (default 30 days), single-use and idempotent.<br>• `POST /v1/not-me {token}` does all of this in one transaction:<br>&nbsp;&nbsp;– restore the snapshot contacts and remove the new one (`restoreContacts`, which takes the user-row lock)<br>&nbsp;&nbsp;– revoke every session, after the contacts are restored<br>&nbsp;&nbsp;– set `frozen_at` (`setFrozen`)<br>&nbsp;&nbsp;– open a `compliance_case` of kind `not_me`<br>&nbsp;&nbsp;– enqueue `account_frozen` to the `old_contacts_sealed` snapshot of the change whose token was pressed (the person who pressed it; on the latest change these are the restored contacts) (pre-flight C4)<br>• `POST /v1/not-me` answers `{ frozen: true }` only and never returns a contact (pre-flight C18).<br>• `NOT_ME_TOKEN_SECRET` is a required env key for api and worker in production (at least 32 bytes, never logged). Without it, recovery is off (`RECOVERY_OFF`) (pre-flight C2).<br>• A used token shows "already handled". An expired or unknown token shows the expired view. `POST` with either answers `NOT_ME_USED` (410), with `detail.state` `"used"` or `"expired"` (pre-flight C17). | Design `recover.notme`. 30 days because the old owner may only notice weeks later. Freezing is still useful after the hold has ended. | A stale link freezes an account that the real owner has to unfreeze through support. |
| D14 | **Compliance cases** (`compliance_cases`):<br>• id, user_id, kind (`person_screen` \| `document_review` \| `id_review` \| `receive_over_threshold` \| `not_me`), status (`open` \| `closed`), opened_at, closed_at, closed_by, note, and `subject_id text NOT NULL` (the identity check id, the contact change id, or the Lagos day for `receive_over_threshold`) (pre-flight C10).<br>• Phase 6 shows them in admin. Until then, `pnpm ops:cases` lists them, and `pnpm ops:case:close <id> --note` closes one.<br>• `pnpm ops:kyc:decide <checkId> approve\|reject --note` settles a `document_review`, a `screen_review` ID check from a `person_screen` case, or a NIN and BVN pair (`review` or `screen_review`) from its `id_review` and `person_screen` cases, decided once for the pair (approve claims the ID, stores it and applies Tier 2 in one transaction) (pre-flight C9).<br>• There is **no audit table yet** (only `config_versions` carries an actor and a reason). Task 4 adds an insert-only `ops_audit` table. Every ops command writes one row with actor `ops-cli:{OS user}`, the action, the subject id (a case, check or user id) and the note. The ops tool connects as the owner, which grants don't bind, so `ops_audit` is made append-only by triggers that raise on `UPDATE`, `DELETE` and `TRUNCATE` (pre-flight C11). | Spec §9: an audit log of every admin action. Case opens also alert (Task 4), as Phase 4's `needs_review` does. | Phase 6 replaces the CLI with console screens. |
| D15 | **Config, seeded in one migration as new versions** that copy the latest and add keys (the Phase 4 D3 pattern):<br>• `risk_settings`: `recoveryHoldSeconds: 86400`, `recoveryAttemptSeconds: 1800`, `notMeTokenTtlSeconds: 2592000`. (`seconds` is capped at 86 400, so this field gets its own bound of 3 600 to 7 776 000.)<br>• `feature_flags`: `tier2Enabled: true`, `tier3Enabled: false`, `recoveryEnabled: true`, and `tier2RequiresBvn: true` (seeded by `0028`).<br>• `risk_settings` also gains `bvnMinConfidence: 90` (an int from 50 to 100, seeded by `0028`), and `sanctionsMinAddresses: 1000` (an int ≥ 1) and `sanctionsMaxDropPct: 20` (an int from 1 to 100), both seeded by `0029`.<br>• `limit_tiers`: `inDailyUsd` per tier (D8).<br><br>`tier3Enabled` stays off until a document vendor is wired. | Admin-controlled config (vision). | `config:set`. |
| D16 | **Uploads.**<br>• `POST` multipart, fields `front`, `back` (optional) and `selfie`. JPEG or PNG only, checked by magic bytes, at most 5 MB each.<br>• They are passed straight to `KycProvider.submitDocument` as `Uint8Array`, and **never written to the database, disk or logs**.<br>• The request log already never records bodies or query strings (it logs method, route pattern, status and time only), so these routes need no change; Task 10 pins it with a test. | PII minimisation, spec §9. The vendor holds the images. | — |
| D17 | **Notifications** (templates in `contracts/notifications.ts`; Security templates go by email **and** SMS, the others by email only):<br>• `identity_verified`: copy from the comms `verified` email.<br>• `limit_reached`: copy from the comms `limit` email. Sent once per user per Lagos day, when a money-out confirm makes `usedToday` reach the daily limit, or on the first `LIMIT_EXCEEDED` refusal of the day.<br>• `verification_review`: from Task 11.<br>• `contact_changed` (Security): copy from the `recover.held` simulation. The SMS is "Settle: your sign-in details changed at {time}. Money can't leave your account until {time tomorrow}. Not you? Open settleme.cash/not-me?t={token}", with the token derived by the handler as in D13 (pre-flight C5).<br>• `recovery_complete` (Security): from Task 11.<br>• `account_frozen` (Security): from Task 11. | The designs exist for three. Task 11 draws the rest. | Copy only. |
| D18 | **Public profile.** `GET /public/:username` adds `identityVerified: boolean` (tier ≥ 2). The pay page shows "Identity verified" (comms `verified`: "payers now see Identity verified on your link"). It is not hideable, like `verifiedBank`.<br>• It is a boolean only, never the tier number. It extends spec §9's `public_profile` field list, so ADR 0013 records it as a spec amendment (pre-flight C22). | Design. | — |
| D19 | **Vendors.**<br>• **KYC and person screening: Dojah**, a founder decision (2026-12-08). Task 15 builds `packages/adapter-dojah`: NIN lookup (`idKinds: ["nin"]`), Validate BVN (`confirmKinds: ["bvn"]`), documents and person screening.<br>• **Address screening: no vendor.** This controller amendment (2026-12-08) replaces the founder's Chainalysis choice, because the free API no longer exists. We screen against our own copy of the US Treasury SDN.XML. The worker refreshes it (Task 7c), and `packages/adapter-ofac` fetches it. The first successful load unblocks Phase 4 crypto withdrawals. | One account and one key cover `KycProvider` and `screenPerson`. The Chainalysis free API is gone: sign-up redirects to a paid product and the endpoint answers 403. The Treasury list is free, keyless and public domain, and holds 1,082 crypto addresses. | Each source is one adapter behind its port. A paid exposure product can replace the list adapter later without touching any caller. |
| D20 | **No ID needed up to the Tier 1 limits** (founder decision, 2026-12-08).<br>• **Tier 1** is sign-up with the bank-name check and nothing else: no BVN, NIN or document. Its money-out limits are whatever `limit_tiers` tier 1 holds in admin config.<br>• **Tier 2 asks for both a NIN and a BVN** (amendment 2026-12-08). The Central Bank of Nigeria's December 2023 circular wants both for Tier 2 and Tier 3 accounts and wallets.<br>&nbsp;&nbsp;– The NIN is looked up and gives the name and date of birth for our name match.<br>&nbsp;&nbsp;– The BVN is confirmed against that name and date of birth.<br>&nbsp;&nbsp;– `feature_flags.tier2RequiresBvn` (default true) turns the BVN step off, and then a NIN alone is enough.<br>&nbsp;&nbsp;– **Turning the flag on lowers no one.** A Tier 2 user with one ID keeps the tier. The missing ID is asked for only on Settings › Verify and the recovery check-up (`settings.recovery`), never in a money flow, and Tier 3 waits until it is added.<br>• **Identity is asked for in the flow, only when:**<br>&nbsp;&nbsp;(a) a cash-out, send or withdrawal is refused with `LIMIT_EXCEEDED` or `AMOUNT_TOO_LARGE` and a higher tier would allow it, or<br>&nbsp;&nbsp;(b) a Tier 2-only feature is opened (crypto withdrawal, `TIER_REQUIRED`).<br>• **How it is asked:** those refusals carry `detail.verifyTier` and `detail.verifyDailyUsd` (strings: error `detail` is `Record<string, string>`, so it cannot hold a nested object). The web shows "Verify your NIN and BVN to raise it to $X a day" inline, linking to `/settings/verify?return={flow}`, and returns to the flow afterwards. The ID names come from `detail.verifyIds` and the country config, so the line reads "Verify your NIN" when `tier2RequiresBvn` is off.<br>&nbsp;&nbsp;– A Tier 2 user's Tier 3 hint reads "Add an ID document to raise it to $X a day". A Tier 1 user whose hint skips to Tier 3 reads "Verify your NIN and BVN, then add an ID document, to raise it to $X a day" (Task 7b, `verifyHint`).<br>&nbsp;&nbsp;– A Tier 2 user missing a Tier 2 ID gets no hint at all, because the missing ID is never asked for in a money flow.<br>• **Never asked:** at sign-up, as a Home banner or gate, or on any receive path. The Settings › Verify row stays available but is never pushed. The `limit_reached` email (D17) is sent only after a real refusal or after reaching the limit, so it is "at that moment".<br>• **Receiving is never blocked, held or delayed by missing KYC.** Spec §10 asks for limits "per direction". Vision and design say "Getting paid is never paused by a limit". On-chain money can't be refused anyway. **The rule: incoming money is always credited in full and immediately spendable within the out limits. Above `inDailyUsd` it is only flagged (D8 case for ops). It is never held**, because the spec defines no inbound hold, and a hold would be a ledger state we have not designed. | V1 had no KYC. Friction below the line loses users, and the money-out limits already bound the risk. | If a regulator later requires holds on large inbound amounts, the flag case is where the hold would start. That would be a new ledger state, planned separately. |

**Out of scope (founder, 2026-12-08):** changing email or phone while signed in. A contact changes only through account recovery (Task 8), which carries the 24-hour hold and the "It wasn't me" link.

## Global Constraints

- The dependency rule (`contracts ← domain ← application ← {persistence, adapters/*} ← apps/*`) stays enforced by dependency-cruiser (`pnpm depcruise`). Only composition roots import adapters.
- A provider name may appear only in its adapter package, env key names, its webhook route path and the composition roots (`tools/providerNames.test.ts`).
- Every adapter call returns `Outcome` (`ok`, `rejected`, `unknown`) with a 10 s deadline. The one exception is `SanctionsListSource.fetchList`, whose download (about 30 MB) has 120 s and is also cut short by the worker's stop signal (R11). Provider message text never crosses the port. **`unknown` never raises a tier, completes a recovery or clears a screen.**
- No user id is ever accepted from a request body. Signed-in routes take it from `requireSession`. Recovery routes take the attempt from the `settle_recovery` cookie.
- **PII:**
  - BVN, NIN, addresses, contacts in recovery and document references are stored only sealed (`FieldCipher.seal`, with `field` labels `users_kyc.bvn`, `users_kyc.nin`, `users_kyc.address`, `identity_checks.number`, `contact_changes.old_contacts`, `contact_changes.new_contact`, `recovery_attempts.new_contact`), with a blind index where lookups need one.
  - Names and dates of birth returned by a provider are never stored.
  - No number, name, date of birth, contact, token or image is ever logged. Logs carry the check id, attempt id or case id only.
- No test or tool calls a live provider.
- **Copy:**
  - Never name a provider (KYC or screening vendor included).
  - Every failure says where the money is or what happens next.
  - "Getting paid is never paused by a limit."
  - In other markets the national ID names change: copy takes the ID names from the country config (only `NG`: "BVN", "NIN") and never hard-codes them in components.
- Use test-driven development: a failing test before code, for every task.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

0. **A brand-new user with no KYC** signs up, receives, cashes out and sends within Tier 1. They are never shown an ID prompt, never redirected to `/settings/verify`, and never refused for missing identity (founder decision D20). Pinned by Task 7, test `a tier 1 user with no identity on file can cash out and send within limits`, and Task 12, e2e `a new user signs up, receives, cashes out and sends without ever being asked for ID`.
1. **A recovery for an account whose bank number is also on another user's account** (a shared business account). Treat it as no match, never pick one (Task 8, test `a bank account on two users is no match`).
2. **"It wasn't me" pressed twice, or after a second recovery on the same account.** The first press freezes; the second shows "already handled". A token from an older change never undoes a newer one; it only freezes (Task 9, test `an older change's token freezes but restores nothing newer`).
3. **A user starts a cash-out, then recovery completes on another device before they confirm.** The confirm is refused, because the lock and the revoked session are checked inside the confirm transaction (Task 7, test `a confirm after recovery is refused`).
4. **A NIN whose name matches the bank name, with a BVN that confirms, but whose screening answers `review`.** The tier stays the same, a case opens, and the number is not recorded in `verified_ids`. A retry while the case is open is `VERIFICATION_IN_REVIEW`, and `kyc:decide approve` on the check raises the tier (Task 5, test `screening review holds the tier and records nothing`; Task 6, test `kyc:decide approve on a screen review raises to tier 2`).
5. **The provider times out during a Tier 2 lookup.** `unknown` spends none of the user's 3 daily tries and records nothing. Its calls still spend the `kyc:calls` budget (D6, Task 7b; Task 5, test `an unknown lookup spends no attempt`, edited in Task 7b).
6. **`tier2RequiresBvn` turned on with Tier 2 users holding one ID.** No one's tier drops. The missing ID is asked for on Verify and the check-up only (Task 7b, test `turning tier2RequiresBvn on lowers no one`).
7. **The sanctions list is empty, refused or older than 48 h.** Every withdrawal screen answers `unknown`, so `SCREENING_UNAVAILABLE`, and nothing is sent (Task 7c, tests `an empty list is unknown` and `a list last checked 48 hours and one minute ago is unknown`). The age is read on the database clock, never a worker's (R7).

---

### Task 1: Config, contracts, error codes and templates

**Files:**
- Create: `packages/persistence/migrations/0026_config_compliance.sql`. The highest existing migration at p4-people `7dc3445` is `0025_link_in_flight.sql`, so this is `0026_config_compliance.sql`.
- Modify:
  - `packages/contracts/src/config.ts` (+ test)
  - `packages/contracts/src/errors.ts`
  - `apps/api/src/middleware/errors.ts` (+ test)
  - `packages/contracts/src/notifications.ts` (+ test)
  - `packages/contracts/src/api.ts` (also the `Test*Body` schemas for Task 2's test routes, beside `TestScreeningBlockBody`)

**Interfaces:**
- **Config shapes:**
  - `limitTiersShape`: each tier gains `inDailyUsd`, which is positive and never below the lower tier's.
  - `riskSettingsShape` gains `recoveryHoldSeconds` (seconds), `recoveryAttemptSeconds` (seconds) and `notMeTokenTtlSeconds` (int, 3 600 to 7 776 000).
  - `featureFlagsShape` gains `tier2Enabled`, `tier3Enabled` and `recoveryEnabled`.
- **The migration** seeds those as new versions of `risk_settings` and `feature_flags` exactly as `0020_config_people.sql` does (`c.value || '{...}'::jsonb` over the latest version). `0020` never touched `limit_tiers`, and its tiers are nested, so the `limit_tiers` version needs `jsonb_set` per tier (`{tiers,1,inDailyUsd}` and so on) over the latest version, keeping owner-set values.
- **`inDailyUsd` is required**, so every test fixture that builds `limit_tiers` must gain it. Find them with `git grep -l dailyUsd` (about 25 files: `packages/application` tests, `apps/api` tests and testing helpers, `apps/worker/src/testing`, `tools/config/src/cli.test.ts`, `apps/web/e2e/withdraw.spec.ts`). Prefer one shared fixture where a file builds the shape by hand.
- **New `ErrorCode`s and their HTTP statuses:**

  | Code | Status |
  |---|---|
  | `ID_MISMATCH` | 422 |
  | `ID_IN_USE` | 409 |
  | `ID_NOT_FOUND` | 422 |
  | `VERIFICATION_UNAVAILABLE` | 503 (`detail.kind` names the failed step from Task 7b on) |
  | `VERIFICATION_IN_REVIEW` | 409 (returned by Tasks 5, 6 and 7b while the user has an open `person_screen`, `document_review` or `id_review` case) |
  | `TIER_OFF` | 403 |
  | `ACCOUNT_FROZEN` | 423 |
  | `RECOVERY_NO_MATCH` | 422 |
  | `RECOVERY_EXPIRED` | 410 |
  | `RECOVERY_OFF` | 403 |
  | `CONTACT_IN_USE` | 409 |
  | `NOT_ME_USED` | 410 (used, expired or unknown token; `detail.state` is `"used"` or `"expired"`) |
  | `UPLOAD_INVALID` | 422 |
- **`NotifyTemplate`** gains `identity_verified`, `limit_reached`, `verification_review`, `contact_changed`, `recovery_complete` and `account_frozen`.
  - Render functions with the D17 copy. The copy for `verification_review`, `recovery_complete` and `account_frozen` is a placeholder line marked `// COPY: Task 11`.
  - SMS is filled only for the three Security templates. The `contact_changed` SMS ends "Not you? Open settleme.cash/not-me?t={token}": the render function takes the derived token as an input (D13, D17).
- **`contracts/src/api.ts`:**
  - `PersonName = { first: string; middle: string | null; last: string }` (ports and domain import it from here).
  - `LimitsView`, copied from Task 7: `{ tier; out: { dailyUsd; perTxUsd; usedTodayUsd; remainingUsd; resetsAt }; tiers: Array<{ tier; dailyUsd; label }>; next: { tier; dailyUsd } | null; moneyOut: { frozen: boolean; locked: boolean; lockedUntil: string | null } }`. As Task 7 built it: `moneyOut` is what the gates decide (`moneyOutStatus`); a freeze wins, and `locked` with a null `lockedUntil` is a lock with no valid end time.
  - `VerificationView`, copied from Task 10: `{ tier; pending: { checkId; since } | null; inReview: boolean; idKinds: string[]; missing: string[]; tier3Enabled: boolean }` (`missing` is added in Task 10, from the Task 7b amendment).
  - `RecoveryStep = "identity" | "contact" | "verify" | "awaiting_review" | "done" | "dead"`. Every recovery response is `{ step: RecoveryStep }` (pre-flight C24).
  - `identityVerified: boolean` on `PublicProfileResponse`.
- The status table is `STATUS` in `apps/api/src/middleware/errors.ts` (a `Record<string, ...>`, so a missing code is not a type error: the `every new error code maps to its status` test is what catches it).

- [ ] **Step 1: Write failing tests:**
  - `limit tiers need inDailyUsd and keep it ascending`
  - `notMeTokenTtlSeconds accepts 30 days`
  - `the migration copies owner-set values and adds the new keys`. This is a persistence test against the real database, in the style of `packages/persistence/src/migration0020.test.ts` (new file `migration0026.test.ts`).
  - `contact_changed renders the not-me link in email and SMS`: both contain `not-me?t=` followed by the given token
  - `limit_reached renders the next tier as the strong row`
  - `every new error code maps to its status`
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/contracts --filter=@settle/persistence --filter=@settle/api`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline (`pnpm turbo build typecheck lint test && pnpm depcruise`). Expected: pass.
- [ ] **Step 4:** Commit `feat(config): compliance, recovery and in-direction limit settings`.

### Task 2: Ports, fakes and unconfigured adapters

**Files:**
- Modify:
  - `packages/ports/src/providers.ts`
  - `packages/fakes/src/fakeScreening.ts`
  - `packages/fakes/src/index.ts`
  - `packages/fakes/src/conformance/index.ts`
  - `packages/application/src/screening/unconfigured.ts`
  - `apps/api/src/routes/testing.ts`, `apps/api/src/types.ts` (the `Fakes` type and the `kyc` dep) and `apps/api/src/compose.ts` (wiring)
  - `packages/contracts/src/api.ts` (the `Test*Body` schemas for the routes below)
- Create:
  - `packages/fakes/src/fakeKyc.ts`
  - `packages/fakes/src/conformance/kyc.ts`
  - `packages/fakes/src/conformance/screening.ts` (two suites: `screenPersonConformance` and `screenAddressConformance`)
  - `packages/application/src/compliance/unconfiguredKyc.ts` (+ tests)

**Interfaces:**
- **`KycProvider` and `screenPerson`** as D1 and D2, plus `KycManifest { provider: string; idKinds: Array<"bvn" | "nin">; documents: boolean }`. (Task 7b adds `confirmId`, `confirmKinds`, the `idKinds`/`confirmKinds` fake options and `setIdentity`'s `dob`.)
- **`createFakeKyc({ db?, store? })`**, using the fake store namespace `kyc`. Test hooks:
  - `setIdentity(kind, number, name: PersonName)`: `lookupId` returns it. An unset number is `rejected("NOT_FOUND")`. A number ending `99` is `unknown`.
  - `submitDocument({ ref, ... })` returns `providerRef = "doc_" + ref`, where `ref` is the caller's pre-generated `identity_checks.id` (pre-flight C15). The result starts as `pending`. A test can therefore derive the `providerRef` from the check id.
  - `setDocumentResult(providerRef, status, name)`: what the next `documentResult` returns.
- **`createFakeScreening`** gains `flagPerson(lastName, result: "review" | "blocked")` and `unflagPerson(lastName)`. Everyone else is `clear`. The fake store is shared across tests (commit `09ce243` made every test undo its fake flag overlay and blocked address), so every test that sets an identity, a document result or a flagged person must undo it in `afterEach`: `createFakeKyc` gains `clearIdentity(kind, number)` for the same reason.
- **`createUnconfiguredKyc()`** answers `unknown` to everything, with manifest `{ provider: "unconfigured", idKinds: [], documents: false }`. `createUnconfiguredScreening().screenPerson` answers `unknown`.
- **Conformance suites** `kycConformance(make)`, `screenPersonConformance(make)` and `screenAddressConformance(make)`, one per operation group, so an adapter that implements only one screening operation can pass its own suite (pre-flight C16):
  - The result is always a well-formed `Outcome`.
  - `documentResult` on an unknown ref is `rejected` or `unknown`, and never throws.
- **Wiring (pre-flight C1):** `apps/api/src/compose.ts` wires `kyc` and `screening.screenPerson` now, so every later task's routes and e2e run against them: `PROVIDERS=fake` → `createFakeKyc` and the fake screening; `PROVIDERS=real` → `createUnconfiguredKyc` and `createUnconfiguredScreening`. Task 6 wires the worker. Task 14 only adds the composition test.
- **Test routes,** following the existing `POST /v1/_test/screening/block`: they live in `apps/api/src/routes/testing.ts`, are registered only when `PROVIDERS=fake` and `SETTLE_ENV !== "production"` (behind `testRoutesKeyGate` on staging), parse a `Test*Body` from `packages/contracts/src/api.ts`, and act through the `Fakes` handle in `apps/api/src/types.ts`. `POST /v1/_test/users/tier` already exists and stays for tests that need a Tier 2 user without verifying. All new routes are fake-only:
  - `POST /v1/_test/kyc/identity`
  - `POST /v1/_test/kyc/document-result`
  - `POST /v1/_test/screening/person`
  - Two more fake-only routes follow the same rules but land with the functions they call (pre-flight C14): `POST /v1/_test/kyc/decide` in Task 6 and `POST /v1/_test/users/frozen` in Task 9.

- [ ] **Step 1: Write failing tests:**
  - `fake lookup returns the set identity`
  - `a number ending 99 is unknown`
  - `an unset number is NOT_FOUND`
  - `a flagged surname screens as review`
  - `unconfigured kyc and screenPerson answer unknown`
  - `a submitted document's providerRef is doc_ plus the ref`
  - `the fake api wires kyc and the real api wires unconfigured kyc`
  - All three conformance suites run against the fakes and the unconfigured adapters.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(ports): KycProvider and person screening, with fakes`.

### Task 3: Domain rules: names, tiers and the money-out block

**Files:**
- Create:
  - `packages/domain/src/compliance/names.ts`
  - `packages/domain/src/compliance/tiers.ts`
  - `packages/domain/src/compliance/moneyOut.ts` (+ tests)
- Modify:
  - `packages/domain/src/index.ts`
  - `packages/domain/src/limits.ts` (+ test): the domain's `LimitTiers` tier type gains `inDailyUsd` (from Task 1's shape), read by `receiveCrossesThreshold` (pre-flight C21)

**Interfaces:**
- `namesMatch(id: PersonName, bankName: string): "match" | "mismatch"` (D3).
- `tierFor(f: { tier2Check: boolean; documentApproved: boolean; hasAddress: boolean }): 1 | 2 | 3`. It is the single source of the tier: Task 5, Task 6 and the ops `kyc:decide` compute the tier with it before `setTier` (pre-flight C21). **Superseded by Task 7b:** `tierFor` gains a required `tier2IdsComplete`, and the `tierFor` tests below gain `tier2IdsComplete: true`.
- `moneyOutBlock(p: { frozenAt: Date | null; moneyOutLockedUntil: Date | null }, now: Date): null | { code: "ACCOUNT_FROZEN" } | { code: "MONEY_OUT_LOCKED"; unlockAt: Date }`. **Superseded by Task 7:** `unlockAt` is `Date | null`.
- `receiveCrossesThreshold(i: { tier: number; limits: LimitTiers; receivedBefore: Usd; amount: Usd }): boolean`. It is true only when this deposit takes the day's total from at or below `inDailyUsd` to above it.

- [ ] **Step 1: Write failing tests:**

```ts
expect(namesMatch({ first: "Ada", middle: "Chioma", last: "Okafor" }, "OKAFOR ADA CHIOMA")).toBe("match");
expect(namesMatch({ first: "Ada", middle: null, last: "Okafor" }, "Okafor-Ada")).toBe("match");
expect(namesMatch({ first: "Adé", middle: null, last: "Okafor" }, "ADE OKAFOR")).toBe("match");
expect(namesMatch({ first: "Ada", middle: null, last: "Okafor" }, "Adaeze Okafor")).toBe("mismatch");
expect(namesMatch({ first: "Ada", middle: null, last: "Okafor" }, "OKAFOR")).toBe("mismatch");
expect(tierFor({ tier2Check: true, documentApproved: true, hasAddress: false })).toBe(2);
expect(moneyOutBlock({ frozenAt: t0, moneyOutLockedUntil: later }, now)).toEqual({ code: "ACCOUNT_FROZEN" });
expect(moneyOutBlock({ frozenAt: null, moneyOutLockedUntil: earlier }, now)).toBeNull();
expect(moneyOutBlock({ frozenAt: null, moneyOutLockedUntil: later }, now)).toEqual({ code: "MONEY_OUT_LOCKED", unlockAt: later });
expect(tierFor({ tier2Check: false, documentApproved: true, hasAddress: true })).toBe(1);
expect(tierFor({ tier2Check: true, documentApproved: true, hasAddress: true })).toBe(3);
expect(receiveCrossesThreshold({ tier: 1, limits, receivedBefore: usd(900_000_000n), amount: usd(200_000_000n) })).toBe(true);
expect(receiveCrossesThreshold({ tier: 1, limits, receivedBefore: usd(1_100_000_000n), amount: usd(1n) })).toBe(false);
```

- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/domain`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run it again. Expected: PASS.
- [ ] **Step 4:** Commit `feat(domain): name matching, tiers and one money-out block`.

### Task 4: Persistence for checks, cases, recovery and freezing

**Files:**
- Create:
  - `packages/persistence/migrations/0027_compliance.sql`
  - `packages/persistence/src/schema/compliance.ts`
  - `packages/persistence/src/repos/complianceRepo.ts`
  - `packages/persistence/src/repos/recoveryRepo.ts` (+ tests)
- Modify:
  - `packages/persistence/src/schema/identity.ts`
  - `packages/persistence/src/repos/accountRepo.ts` (+ test)
  - `packages/ports/src/repos.ts`
  - `packages/persistence/src/uow.ts`, `packages/persistence/src/repos/opsRepo.ts` (`purgeBatch`), `packages/persistence/src/test/harness.ts`
  - `apps/api/src/compose.ts`, `apps/worker/src/compose.ts` (pass `log` to the unit of work), `apps/worker/src/loops/retention.ts` (+ test), `packages/application/src/payouts/quote.test.ts` (a silent log for its own unit of work)

**Interfaces (as built (1b54d61, ddde113)).** Migration `0027_compliance.sql`, edited in place (never deployed). Departures from the original brief: callers pass **plaintext** numbers, addresses and contacts and the repo seals and indexes them (the application has no `FieldCipher`, ADR 0009), and reads return opened values; `now` is passed to `setIdNumber`, `setAddress` and `claimVerifiedId`; `createUnitOfWork(db, { cipher, log })` needs `log`.
- **Tables:** grants follow the app role's pattern in 0021-0024 (`SELECT, INSERT`, plus column-level `UPDATE (...)`).
  - **Existing grants changed:** `users` has **no** table-level `UPDATE` (0004 revoked it and granted columns): 0027 grants `UPDATE (frozen_at, recovery_checked_at, money_out_locked_until)` (`tier` was already granted); `sessions` already has `UPDATE (revoked_at)`. `contacts` gains `GRANT DELETE` (for `replaceContact` and `restoreContacts`).
  - **`users`**: gains `frozen_at`, `recovery_checked_at`. Trigger **`users_money_out_guard`**: for any role other than the table owner, setting `frozen_at` back to NULL is refused ("only ops can unfreeze a user"), and so is clearing `money_out_locked_until` or moving it earlier ("only ops can shorten a money-out lock"). Only the owner (the ops CLI) may do either.
  - **`users_kyc`**: `user_id` pk, `bvn_sealed`, `bvn_bidx`, `nin_sealed`, `nin_bidx`, `address_sealed` (all nullable; sealed and bidx null together), `updated_at` not null. Labels `users_kyc.bvn|nin|address`. `UPDATE` on all six columns. A set-once trigger covers the ID numbers (bidx and sealed).
  - **`verified_ids`**: `kind`, `number_bidx`, pk `(kind, number_bidx)`, `user_id`, `verified_at`, `UNIQUE (user_id, kind)`. `SELECT, INSERT` only.
  - **`identity_checks`**: `id`, `user_id` **nullable** (only when `purpose = 'recovery'`, pre-flight C7), `purpose` (`tier2` | `tier3` | `recovery`), `kind` (`bvn` | `nin` | `document`), `number_sealed` / `number_bidx` (null exactly for a document; label `identity_checks.number`), `provider_ref` (unique when not null), `status` (`pending` | `matched` | `mismatch` | `not_found` | `screen_review` | `approved` | `rejected` | `review`), `created_at`, `decided_at`.
    - `UPDATE (status, decided_at)` only: **the app role cannot update `provider_ref`** (set it at insert).
    - `status` is final once it leaves `pending | screen_review | review`. CHECK: `decided_at` is null exactly for those three statuses; `decided_at` is set once.
  - **`compliance_cases`**: `id`, `user_id` **NOT NULL**, `kind`, `subject_id text NOT NULL`, `status`, `opened_at`, `closed_at`, `closed_by`, `note`. Partial UNIQUE `(user_id, kind, subject_id)` where open. `UPDATE (status, closed_at, closed_by, note)`; a closed case cannot be reopened, re-closed or have its `note` changed (a new case is opened instead).
  - **`ops_audit`**: `id`, `at`, `actor`, `action`, `subject_id`, `note` (nullable). `SELECT, INSERT`; triggers refuse `UPDATE`, `DELETE` and `TRUNCATE`, owner included.
  - **`recovery_attempts`**: `id`, `token_sha256` unique, `user_id` (null until resolved; never returned to the client), `bank_account_id`, `step` (`bank` | `identity` | `contact` | `verify` | `awaiting_review` | `done` | `dead`), `identity_tries` (>= 0), **`identity_passed_at`** (set once by trigger, owner too), `document_check_id` (**partial UNIQUE index**: one attempt per check), `new_contact_kind`, `new_contact_value_sealed` (label `recovery_attempts.new_contact`; null together with kind), `code_hmac`, `code_expires_at`, `code_attempts` (>= 0), `expires_at`, `created_at`. `user_id` and `bank_account_id` are set once. `UPDATE` on those mutable columns including `identity_passed_at`, and `DELETE` (retention).
    - Retention: purged 30 days after `expires_at`, except an `awaiting_review` attempt whose document check is still `pending`, `screen_review` or `review`. `RetentionKind` gains `"recovery_attempts"` and the worker's `RETENTION` gets `{ kind: "recovery_attempts", ageMs: 30 days }`.
  - **`contact_changes`**: `id`, `user_id`, `attempt_id` UNIQUE (**not a foreign key**: attempts are purged while changes must outlive them), `old_contacts_sealed` (JSON `ContactRef[]`; label `contact_changes.old_contacts`), `new_contact_kind`, `new_contact_sealed` (label `contact_changes.new_contact`; the `recovery_complete` handler reads its recipient from here, pre-flight C3), `new_contact_bidx` (= `cipher.index(value)`), `not_me_token_sha256` unique, `not_me_expires_at`, `hold_until`, `created_at`, `undone_at`. `UPDATE (undone_at)` only, set once.
  - **`limit_notices`**: `(user_id, lagos_day date)` pk, `kind` checked to `'reached'`. **`receive_notices`**: `(user_id, lagos_day)` pk.
- **Ports** (`packages/ports/src/repos.ts`). New types: `IdKind`, `CheckKind`, `CheckPurpose`, `CheckStatus`, `IdentityCheck` (number opened), `DeclaredAddress` (`{ line1; line2?; city; state; country: "NG" }`; a zod contract in Task 6 must stay assignable), `KycRecord`, `CaseKind`, `ComplianceCase`, `PendingDocument`, `RecoveryAttemptStep` (`"bank" | RecoveryStep`), `RecoveryAttempt` (with `identityPassedAt: Date | null`), `RecoveryAttemptPatch` (with `identityPassedAt?: Date`), `NewContactChange`, `ContactChange` (opened, omits the token hash, has `undoneAt`); `CashoutProfile.frozenAt`; `Repos.compliance`, `Repos.recovery`. **None of the `ComplianceRepo` or `RecoveryRepo` methods lock the user row** except as marked.
  - **`ComplianceRepo`**:
    - `getKyc(userId): Promise<KycRecord | null>`: opened values, **ops only** (`kyc:decide`); never on a user-facing or recovery path.
    - `kycStatus(userId): Promise<{ hasBvn: boolean; hasNin: boolean; hasAddress: boolean }>`: opens nothing. **Status reads use this.**
    - `idNumberMatches(userId, kind: IdKind, number): Promise<"match" | "differs" | "none">`: compares by blind index and opens nothing. **ID-number comparison (D11) uses this.**
    - `setIdNumber(userId, kind, number, now): Promise<"stored" | "already_set">`: only fills an empty slot; the same number is `stored`; a different one is `already_set` with nothing written.
    - `setAddress(userId, address: DeclaredAddress, now): Promise<void>`: upsert, replaceable.
    - `claimVerifiedId(kind, number, userId, now): Promise<"claimed" | "already_mine" | "taken" | "already_set">`: nothing is written unless `claimed`; `already_set` means the user already holds a different number of that kind.
    - `insertCheck(c: IdentityCheck): Promise<void>`: the caller passes `id`; `number` must be set for an ID check and null for a document; `decidedAt` must be null exactly for `pending`, `screen_review` and `review`.
    - `decideCheck(id, status, at): Promise<boolean>`: only from `pending | screen_review | review`; `decided_at = at` only for a final status (null when moving to `review` or `screen_review`); false if unknown or already final.
    - `pendingDocuments(limit): Promise<PendingDocument[]>`: `{ id, userId (nullable), purpose, providerRef, createdAt }`, document checks at `pending`, oldest first.
    - `checkById(id): Promise<IdentityCheck | null>`: the number is **opened** (plaintext).
    - `countChecksSince(userId, kinds: CheckKind[], since): Promise<number>`: any purpose and status; pass `lagosDayStart(now)`.
    - `pendingCheckOf(userId): Promise<{ checkId; since: Date } | null>`: the newest `pending` check of purpose **`tier2` or `tier3` only** (never a recovery check).
    - `openCase({ id, userId, kind, subjectId, openedAt, note? }): Promise<boolean>`: false if one is already open; the alert `compliance.case_opened` (ids only) fires after commit, only when it returns true.
    - `listCases(status?)`, `openCasesOf(userId): Promise<Array<{ id; kind }>>`, `closeCase(id, by, note: string | null, at): Promise<boolean>`, `audit({ at, actor, action, subjectId, note: string | null }): Promise<void>`.
    - `markLimitNotice(userId, day, "reached"): Promise<boolean>`, `markReceiveNotice(userId, day): Promise<boolean>` (a malformed day throws).
    - `receivedSince(userId, since): Promise<Usd>`: credited deposits, **excluding** Settle-origin transfer credits (`from_settle` or send-linked) **and payout refunds** (`payout_id IS NULL`). A refund that lands before it is linked to its payout still counts until linked.
  - **`RecoveryRepo`**:
    - `insertAttempt({ id, tokenSha256, expiresAt, createdAt }): Promise<void>` (step `bank`).
    - `attemptByToken(sha, now): Promise<RecoveryAttempt | null>`: null if unknown, `expires_at <= now` or dead. No lock.
    - `attemptByTokenForUpdate(sha, now)`: the same, but **locks the attempt row `FOR UPDATE`**; read with this inside any transaction that writes an identity try or a code attempt.
    - `attemptById(id)`: no expiry or dead filter, no lock.
    - `attemptByDocumentCheck(checkId): Promise<RecoveryAttempt | null>`: no lock, no expiry filter; null if none (also once purged).
    - `advanceAttempt(id, fromStep | fromStep[], patch): Promise<boolean>`: conditional on the step; `patch.newContact` is plaintext (sealed by the repo); `patch.identityPassedAt` is set once.
    - `bankAccountOwners(bankCode, accountNumber /* plaintext */): Promise<Array<{ userId; bankAccountId; accountName; verified }>>`: every owner, verified or not, oldest first.
    - `insertContactChange(c: NewContactChange): Promise<boolean>`: false if the attempt already has a change.
    - `contactChangeByToken(sha)`, `contactChangeById(id)`, `latestContactChange(userId)`: `Promise<ContactChange | null>` (no expiry filter).
    - `markUndone(id, at): Promise<boolean>`.
  - **`IdentityRepo.findUserIdByContact(contact): Promise<string | null>`**: when found, **locks the user row `FOR SHARE`** until commit. Sign-in must call `createSession` in the same transaction.
  - **`AccountRepo`** gains (`lockCashoutProfile` stays the user-row lock `FOR UPDATE` and now returns `frozenAt`):
    - `replaceContact(userId, kind, value): Promise<boolean>` and `restoreContacts(userId, contacts: ContactRef[]): Promise<boolean>`: **each takes the user-row lock `FOR UPDATE` itself**. `replaceContact` is false (nothing changed) if another user holds the contact; `restoreContacts` removes all the user's contacts, re-inserts the snapshot, skips a contact another user now holds and then returns false.
    - `revokeAllSessions(userId, at): Promise<number>`.
    - `setFrozen(userId, at | null): Promise<boolean>`: `null` throws for the app role (trigger); only the owner unfreezes.
    - `extendMoneyOutLock(userId, until): Promise<void>`: `greatest(existing, until)`; any app-role write that would shorten or clear a lock throws.
    - `setTier(userId, tier: 1 | 2 | 3): Promise<void>`, `setRecoveryChecked(userId, at): Promise<void>`.
  - **Lock order for completing a recovery and for "It wasn't me":** take the user-row lock, read the old-contacts snapshot, change the contacts (`replaceContact` or `restoreContacts`), and only then `revokeAllSessions`.
  - `OpsRepo.purgeBatch("recovery_attempts", ...)` as above.

- [ ] **Step 1: Write failing repo tests (real Postgres):**
  - `claimVerifiedId refuses another user's number`
  - `a second open case of the same kind and subject is not opened`
  - `attemptByToken ignores expired attempts`
  - `extendMoneyOutLock never shortens a lock`
  - `revokeAllSessions revokes every session`
  - `the app role cannot update a check's number`
  - `sealed columns never hold plaintext`: insert a known number and a known contact, then grep the `identity_checks`, `users_kyc` and `contact_changes` rows.
  - `ops_audit refuses update, delete and truncate, even for the owner`
  - `countChecksSince counts only the given kinds since the Lagos day start`
  - `receivedSince excludes Settle transfer credits`
  - `latestContactChange returns the newest change`
  - `a check can be stored with no user`
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/persistence`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(persistence): identity checks, cases, recovery attempts and freezing`.

### Task 5: Tier 2 verification

**Files:**
- Create: `packages/application/src/compliance/verifyId.ts`, `packages/application/src/compliance/screenPerson.ts` (+ tests)
- Modify:
  - `packages/application/src/index.ts`, `apps/worker/src/loops/outbox.ts` (the topic table)
  - `apps/worker/src/handlers/notifySecurity.ts` (+ test) and `packages/application/src/transfers/withdrawAddresses.ts` (`NOTIFY_SECURITY` payload type), keeping `withdraw_address_added` working unchanged (pre-flight C23)
  - `packages/config/src/env.ts` (+ test): `NOT_ME_TOKEN_SECRET`, required for api and worker when `SETTLE_ENV=production`, at least 32 bytes, never logged; absent outside production means recovery is off (Task 8 answers `RECOVERY_OFF`) (pre-flight C2). It lands here because this handler derives the not-me token; Task 8 hashes it.
- Create: `apps/worker/src/handlers/notifyCompliance.ts` (+ test), topic `notify.compliance`, for `identity_verified`, `limit_reached` and `verification_review` (email only, to the user's current email contact).
- **`notifySecurity` today** (`apps/worker/src/handlers/notifySecurity.ts`, topic `notify.security`, `NOTIFY_SECURITY` in `transfers/withdrawAddresses.ts`) accepts only the template `withdraw_address_added` with payload `{ template, userId, addressId, channel }` and reads the user's **current** contacts. Generalise it for `contact_changed`, `recovery_complete` and `account_frozen`:
  - one message per channel; payloads carry ids only (`changeId` and `channel`), never a contact, name or token
  - the change is read with `RecoveryRepo.contactChangeById` (Task 4), which returns `oldContacts` and `newContact` already opened
  - **recipients come from the contact change's stored snapshot (`oldContacts`, `newContact`)**, because after recovery `contactsOf(userId)` returns only the new contact (pre-flight C3, C4):
    - `contact_changed` → `oldContacts`
    - `account_frozen` → `oldContacts` of the change whose token was pressed (Task 9 enqueues that change's id)
    - `recovery_complete` → `newContact`
  - for `contact_changed`, the handler derives `token = base64url(HMAC-SHA256(NOT_ME_TOKEN_SECRET, changeId))` and passes it to the render, so both email and SMS carry `settleme.cash/not-me?t={token}` (D13, pre-flight C5)

**Interfaces** (as built in Task 5. **Superseded in part by Task 7b**, which is the current rule wherever they differ: the input becomes `{ nin, bvn }`, the in-review set becomes `IN_REVIEW_CASES` with `id_review`, the cap counts tries (unpaired rows), the in-flight guard holds 60 s, calls spend the `kyc:calls` budget, and `tierFor` gains `tier2IdsComplete`):
- `verifyTier2(deps, userId, { kind: "bvn" | "nin", number }): Promise<Outcome<{ tier: 2 | 3 } | { review: true }>>` (pre-flight C23). Task 7b replaces the input with `{ nin: string; bvn: string | null }`.
  1. `tier2Enabled` (`TIER_OFF`); the user is at tier 1 (a no-op `ok({ tier })` if already ≥ 2); the number is 11 digits (`VALIDATION`).
  2. An open `person_screen` or `document_review` case for the user (`openCasesOf`) → `VERIFICATION_IN_REVIEW`, with no lookup and nothing written (pre-flight C9). Task 7b adds `id_review`.
  3. Rate limit (D6): `countChecksSince(userId, ["bvn", "nin"], lagosDayStart(now))`, which counts purposes `tier2` and `recovery` and never `document` checks. An `unknown` answer writes no check, so it spends no try (from Task 7b its calls spend the `kyc:calls` budget, and the count skips paired rows).
  4. `kyc.lookupId`:
     - `rejected NOT_FOUND` → check `not_found`, `ID_NOT_FOUND`
     - `unknown` → `VERIFICATION_UNAVAILABLE`, nothing written
  5. `namesMatch` against the user's verified bank account name; any of their verified accounts may match. A mismatch → check `mismatch`, `ID_MISMATCH`.
  6. `screening.screenPerson`:
     - `unknown` → `VERIFICATION_UNAVAILABLE`, nothing written
     - `review` or `blocked` → check `screen_review` (inserted with the number, which the repo seals, so ops can approve it later via `checkById`), open case `person_screen` with `subject_id` = the check id, enqueue `verification_review`, return `ok({ review: true })`
  7. In one transaction: `claimVerifiedId` (`taken` → `ID_IN_USE`, and the check is `mismatch`; `already_set` is not expected for a tier-1 user, so roll back and answer `ID_MISMATCH` rather than throw: the user already holds a different number of that kind), `setIdNumber` (its `"already_set"` answer is handled the same way: roll back, `ID_MISMATCH`), the check `matched`, `setTier(tierFor({ tier2Check: true, documentApproved, hasAddress }))` (pre-flight C21; Task 7b adds `tier2IdsComplete` and raises the tier only when `tierFor` is above the current one), enqueue `identity_verified`.
- The Tier 2 apply step (7) is exported as `applyTier2(deps, checkId)`, idempotent, so the ops `kyc:decide approve` on a `screen_review` check (Task 6) runs the same code (pre-flight C9).
- The confirm path holds the user row lock (`lockCashoutProfile`), so two concurrent verifications serialise.
- **Locking note:** `IdentityRepo.findUserIdByContact` holds the found user's row `FOR SHARE` until the transaction ends. A transaction must not, after calling it, take `FOR UPDATE` on (or update) the same user (`lockCashoutProfile`, `replaceContact`, `restoreContacts`, `setTier` and so on), or it can deadlock with a concurrent one doing the same. Call it in a transaction of its own, or only for a different user.

- [ ] **Step 1: Write failing tests** (Task 7b Step 1 says what becomes of each one):
  - `a matching BVN raises the tier and sends identity_verified`
  - `a NIN works the same`
  - `a mismatched name is ID_MISMATCH and the tier stays 1`
  - `a number verified on another account is ID_IN_USE`
  - `an unknown lookup spends no attempt` (Review Focus 5)
  - `screening review holds the tier and records nothing` (Review Focus 4): no `verified_ids` row, the tier is 1, one `person_screen` case is open, and a retry is `VERIFICATION_IN_REVIEW` with no lookup made (the fake records zero new `lookupId` calls)
  - `applyTier2 on a screen_review check raises the tier once`: called twice, one `verified_ids` row and one `identity_verified`
  - `a fourth lookup in one Lagos day is RATE_LIMITED`
  - `document checks do not count toward the lookup cap`
  - `a tier 3 user verifying again gets ok with tier 3`
  - `contact_changed reaches the old contacts with a token link in email and SMS`, `recovery_complete reaches the new contact` and `account_frozen reaches the pressed change's old contacts` (handler tests, with a seeded contact change)
  - `withdraw_address_added still sends as before`
  - `production config without NOT_ME_TOKEN_SECRET fails to load`
  - `tier2Enabled off is TIER_OFF`
  - `the number never appears in logs`: capture the logger
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/application`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(compliance): Tier 2 with BVN or NIN, name match and person screening`. (Done. Task 7b changes Tier 2 to NIN and BVN.)

### Task 6: Tier 3 and document checks

**Files:**
- Create:
  - `packages/application/src/compliance/verifyDocument.ts`
  - `packages/application/src/compliance/documentPoll.ts`
  - `apps/worker/src/loops/kycPoll.ts`
  - `tools/ops/` (package `@settle/tool-ops`: `cases`, `case:close`, `kyc:decide`, `unfreeze`, `id:release`; root scripts `ops:*`), all with tests
- Modify: `apps/worker/src/worker.ts`, `apps/worker/src/compose.ts` (wire `kyc` and `screening.screenPerson`: fake for `PROVIDERS=fake`, unconfigured for `real`; pre-flight C1), `apps/api/src/routes/testing.ts` and `packages/contracts/src/api.ts` (`POST /v1/_test/kyc/decide`, below), `apps/worker/src/health.ts` (add `"kyc"` to `HealthLoop`), `apps/worker/src/types.ts` (`kycPollIntervalMs`, default 60 000, and the `kyc` dep), `package.json` (root scripts `ops:*` and the `depcruise` path list, which names `tools/escrow tools/config` explicitly), `pnpm-workspace.yaml` (lists each tool: add `tools/ops`)

**Interfaces:**
- `submitTier3(deps, userId, { address, front, back?, selfie }): Promise<Outcome<{ checkId: string }>>`
  - Requires `tier3Enabled` (`TIER_OFF`) and tier 2 (`TIER_REQUIRED`).
  - Validates the address shape and the images (D16; `UPLOAD_INVALID`).
  - An open `person_screen` or `document_review` case → `VERIFICATION_IN_REVIEW` (pre-flight C9). Task 7b replaces this set with `IN_REVIEW_CASES`, which adds `id_review`, and adds TIER_REQUIRED for a user missing a Tier 2 ID.
  - Rate limit (D6): `countChecksSince(userId, ["document"], lagosDayStart(now)) < 3`.
  - Pre-generate the check id and call `submitDocument({ ref: checkId, ... })` (pre-flight C15): `unknown` → `VERIFICATION_UNAVAILABLE`, and nothing stored.
  - Then store the address (`setAddress(userId, address, now)`, plaintext; the repo seals it) and insert the `pending` `document` check with that id and the `providerRef` (`insertCheck` with `decidedAt` null; `provider_ref` can only be set at insert, never updated).
- `pollDocuments(deps): Promise<boolean>` runs from the worker loop `kycPoll` every 60 s, for at most 50 checks per tick. **It follows the Phase 4 poll contract** (`pollEvery` in `worker.ts`, `resolveTransfers` in `transfers/resolve.ts`): it returns `false` if any check threw or any `documentResult` came back `unknown`, and only a clean pass beats the heartbeat, so a vendor outage shows as a stale `kyc` loop rather than a silent one. One check's failure is logged (ids only) and the pass goes on. The loop is registered as `pollEvery("kyc", "kyc.poll", createKycPoll(deps))` beside `payouts` and `transfers`. For each pending check, `documentResult`:
  - `pendingDocuments(50)` gives `{ id, userId, purpose, providerRef, createdAt }`; a check is moved with `decideCheck(id, status, at)` (a boolean: false means it is already final, so do not apply the result twice).
  - The name is matched against (pre-flight C7):
    - purpose `tier3`: any of the user's verified bank account names
    - purpose `recovery`: the attempt is found with `RecoveryRepo.attemptByDocumentCheck(checkId)`, and only the attempt's step-1 account name is matched. **A null attempt** (none, or already purged), a check with **no user**, or an attempt whose `bank_account_id` is not one verified account of that user → the check is `rejected` automatically and never completes. **No case opens** (`compliance_cases.user_id` is NOT NULL, so a null-user check cannot have one; a 72 h pending case for a null-user check is skipped too) and no notification is sent. `kyc:decide` applies the same rule: a null `attemptByDocumentCheck` means the check is rejected.
  - `approved` + `namesMatch` + `screenPerson` `clear` → the check is `approved`, and the result is applied:
    - purpose `tier3`: `setTier(tierFor({ tier2Check: true, documentApproved: true, hasAddress }))` with `hasAddress` from `kycStatus` (pre-flight C21), and enqueue `identity_verified`. **Superseded by Task 7b (`approveDocument`, R3):** `tier2Check: profile.tier >= 2` plus `tier2IdsComplete`, and `identity_verified` only when the tier rose.
    - purpose `recovery`: when the document check is approved, set `identity_passed_at` on the attempt (`advanceAttempt(..., { identityPassedAt: now })`; set once). Then call `completeRecovery` (Task 8), which advances only an attempt at `awaiting_review`. If the attempt is still at `contact` or `verify`, the check stays `approved` and `recoveryVerify` completes it when the code is verified (pre-flight C6).
  - `approved` with a mismatch, or `review`, or a screen `review`/`blocked` → the check is `review`, a case `document_review` opens, and `verification_review` is enqueued.
  - `rejected` → the check is `rejected`, and `verification_review` is enqueued with the refusal variant.
  - `pending` or `unknown` → leave it. After 72 h pending, open a `document_review` case once.
- **The ops tool** (`tools/ops`, package `@settle/tool-ops`) follows `tools/config`: root scripts run `turbo build --filter=@settle/tool-ops` and then `node tools/ops/dist/<name>-cli.js`, and it connects with the owner `DATABASE_URL` (as `config:set` does), not the app role.
- `ops kyc:decide <checkId> approve|reject --note` calls the application function `settleCheck(deps, checkId, decision, { actor, note })` in `compliance/documentPoll.ts`:
  - It accepts a `document` check in `review` or `pending`, or a `screen_review` ID check (pre-flight C9).
  - **approve** applies the same effect as an automatic approval, idempotently. For a `screen_review` ID check that is `applyTier2` (Task 5), reading the number with `checkById` (opened; `getKyc` is ops-only and not needed): claim the ID, store it and apply the tier in one transaction. `ID_IN_USE` still refuses.
  - **reject** marks the check `rejected` and notifies.
  - Both close the case and write an audit row.
- **Test route** (fake-only, the rules of Task 2's test routes; pre-flight C14): `POST /v1/_test/kyc/decide {checkId, decision: "approve" | "reject"}` calls the same `settleCheck` with actor `test`.
- `ops unfreeze <username> --note <text> --yes` clears `frozen_at` and closes the `not_me` case. It works only because the tool connects as the table owner: the app role cannot clear `frozen_at` (`users_money_out_guard`).
- `ops cases [--open]` lists cases, ids only, with no PII.
- `ops id:release <username> <bvn|nin> --note <text> --yes` (as Task 6 built it) settles a proven ID_IN_USE dispute (an impersonator verified someone else's number; Task 5 review F3): as the owner, in one transaction, it deletes that user's `verified_ids` row for the kind, clears the matching `users_kyc` number, sets the user's tier back to 1, freezes the user (`frozen_at = now`), and writes an audit row (ids and kind only, never the number). The real owner can then verify. Test: `id:release frees the number, drops the holder to tier 1 and freezes them`.
  - **Changed in Task 7b (R9):** the usage becomes `pnpm ops:id:release <username> [--kind bvn|nin] --note <text> --yes`. By default it deletes every Tier 2 ID the user holds (NIN and BVN) and clears the matching `users_kyc` numbers; `--kind` releases that kind only; a positional kind is a usage error.

- [ ] **Step 1: Write failing tests:**
  - `tier 3 needs tier 2 first`
  - `a PDF is UPLOAD_INVALID`, and so is a 6 MB JPEG
  - `the images are never stored`: assert no column or table received the bytes, and the fake received them once
  - `an approved document raises to tier 3`
  - `a name mismatch on the document opens a review case`
  - `kyc:decide approve on a screen review raises to tier 2` (Review Focus 4)
  - `kyc:decide approve completes a pending recovery`: written with Task 8's fixture, and marked `it.todo` until Task 8 lands
  - `an approved recovery document with no user is rejected and never completes`: marked `it.todo` until Task 8 lands
  - `a recovery document approved before the contact step leaves the attempt at contact`: marked `it.todo` until Task 8 lands
  - `the providerRef is doc_ plus the check id`
  - `a document pending 72 hours opens one case`
  - `unfreeze clears the freeze and audits it`
  - `the worker composes kyc for fake and real providers`
  - `the kyc decide test route is absent when PROVIDERS=real`
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(compliance): Tier 3 documents, a polling worker and ops commands`.

### Task 7: Limits across directions

**Files:**
- Create: `packages/application/src/compliance/limits.ts` (+ test)
- Modify:
  - `packages/application/src/payouts/quote.ts`, `packages/application/src/payouts/confirm.ts`, `packages/application/src/payouts/options.ts`
  - `packages/application/src/transfers/quote.ts` (its `priceAndStore` holds the one lock check for both sends and withdrawals; `transfers/quoteWithdraw.ts` has no check of its own and is covered through it), `packages/application/src/transfers/confirm.ts` (`gates`)
  - `packages/application/src/deposits/recordDeposit.ts` (+ tests)
  - `packages/application/src/transfers/withdrawAddresses.ts` (`withdrawalsAllowed`: the verify hint on `TIER_REQUIRED`)
  - `packages/application/src/payouts/options.ts` (`CashoutOptions` gains `frozen` and `locked`, pre-flight C26) and `packages/contracts/src/api.ts` (`LimitsView.moneyOut.locked`)
  - `packages/domain/src/compliance/moneyOut.ts` (+ test): `unlockAt: Date | null` (see Interfaces)

**Interfaces:**
- Every inline `moneyOutLockedUntil` check is replaced by `moneyOutBlock` (D9): `payouts/quote.ts`, `payouts/confirm.ts`, `transfers/quote.ts` (`priceAndStore`) and `transfers/confirm.ts` (`gates`). `payouts/options.ts` reads the lock for display, as the gates decide it (`moneyOutStatus`): `CashoutOptions` gains `frozen: boolean` and `locked: boolean` there, and `moneyOutLockedUntil` is null when the lock has no valid end time. The Home banners read `frozen` and `locked` (Task 12). `ACCOUNT_FROZEN` carries no detail; `MONEY_OUT_LOCKED` keeps `{ unlockAt }`.
- **`moneyOutBlock` returns a safe time (controller ruling after Task 3's review, 2026-12-08).** Task 3 made the block fail closed when `now` or `moneyOutLockedUntil` is an Invalid Date, which left `unlockAt` possibly invalid (`toISOString()` would throw and turn a 423 into a 500). This task changes the locked result in `packages/domain/src/compliance/moneyOut.ts` (+ test) to `{ code: "MONEY_OUT_LOCKED"; unlockAt: Date | null }`, with `null` whenever the unlock time is not a valid date. The four gates build the refusal from it: with a time, the existing words and `{ unlockAt }` detail; with `null`, "Money can't leave your account right now. Your balance is safe." and no detail. Tests: `an invalid lock time refuses with MONEY_OUT_LOCKED and no time` (domain) and `a corrupt lock time still refuses the confirm` (application, cash-out and send).
- `limitsView(deps, userId): Promise<LimitsView>`:
  - `LimitsView = { tier; out: { dailyUsd; perTxUsd; usedTodayUsd; remainingUsd; resetsAt }; tiers: Array<{ tier; dailyUsd; label }>; next: { tier; dailyUsd } | null; moneyOut: { frozen: boolean; locked: boolean; lockedUntil: string | null } }` (`moneyOut` as the gates decide it; `lockedUntil` is null when `locked` has no valid end time)
  - Amounts are micro-USD strings, as in the Phase 3 options.
  - `label` comes from the country config: T1 "Bank name verified", T2 "BVN or NIN", T3 "ID document". **Superseded by Task 7b:** labels come from `tierLabels(tier2RequiresBvn)`, so T2 is "NIN and BVN", or "NIN" with the flag off.
- After a confirm (cash-out or transfer) commits, if `usedToday ≥ daily`, then in **one transaction of its own** `markLimitNotice(userId, day, "reached")` and, only if it returned true, enqueue `limit_reached` (the outbox rule, spec §8; pre-flight C25). A `LIMIT_EXCEEDED` refusal does the same in its own transaction (the refused confirm's transaction has rolled back). The notice is marked once per user per day.
- `recordDeposit`, after crediting a user (not a Settle-origin transfer credit): `receivedBefore = receivedSince(userId, lagosDayStart(now))` minus this credit (Task 4: `receivedSince` already excludes transfer credits **and payout refunds**; a refund that lands before it is linked to its payout still counts until linked, a known gap). If `receiveCrossesThreshold` and `markReceiveNotice`, open the case `receive_over_threshold` with `subject_id` = the Lagos day as `YYYY-MM-DD` (a text column, pre-flight C10). It **never** affects the credit, its timing or its availability (D20).
- **D20 verify hint:** `LIMIT_EXCEEDED` and `AMOUNT_TOO_LARGE` refusals from cash-out, send and withdraw quotes and confirms, and the withdraw `TIER_REQUIRED`, gain `detail.verifyTier` and `detail.verifyDailyUsd` (strings, as `detail` is `Record<string, string>`).
  - It names the lowest enabled higher tier whose `perTxUsd ≥ amount` and `dailyUsd ≥ usedToday + amount`. It is omitted when no such tier exists, or when `tier2Enabled` is off (or `tier3Enabled`, for a Tier 2 user). For `TIER_REQUIRED`, `amount` and `usedToday` are 0 (pre-flight C12).
  - The existing `LIMIT_EXCEEDED` `detail.remainingUsd` stays, so the web can say "You can move ${remaining} more today".
  - It is built by one helper, `verifyHint(i: { tier: number; limits: LimitTiers; flags: FeatureFlags; amount: Usd; usedToday: Usd }): Record<string, string>` (empty when omitted; Task 7b adds `missingIds` and `verifyIds`), in `compliance/limits.ts`, and merged into the refusals' detail where `LIMIT_EXCEEDED` and `AMOUNT_TOO_LARGE` are built: the `refusalOf`-style switches in `payouts/quote.ts` (line ~28) and `transfers/quote.ts` (line ~44), and the withdraw `TIER_REQUIRED` in `transfers/withdrawAddresses.ts` (`withdrawalsAllowed`).

- [ ] **Step 1: Write failing tests:**
  - `a tier 1 user with no identity on file can cash out and send within limits` (Review Focus 0): no `users_kyc` row; both confirms succeed, and no refusal carries `verifyDailyUsd`
  - `a limit refusal carries the next tier as a verify hint`: tier 1, usedToday $150, amount $100 → `verifyTier` "2", `verifyDailyUsd` "2000000000", `remainingUsd` "50000000"
  - `no verify hint when no tier would allow the amount`: usedToday + amount above tier 3's daily limit → no `verifyTier`
  - `the hint skips a tier whose daily limit the day's total would still exceed`: tier 1, usedToday $150, amount $1,900 → `AMOUNT_TOO_LARGE` with `verifyTier` "3" (tier 2's $2,000 a day can't hold $2,050)
  - `no verify hint when tier2Enabled is off`
  - `a tier 1 receive over inDailyUsd is credited in full and immediately available`
  - `a frozen account cannot cash out, send or withdraw`: three tests, one per confirm
  - `a confirm after recovery is refused` (Review Focus 3): quote, then extend the lock in another transaction, then confirm → `MONEY_OUT_LOCKED`
  - `reaching the daily limit sends one limit_reached a day`: two confirms that reach it and one refusal → one `limit_notices` row and one outbox row
  - `a refused confirm still records the limit notice`
  - `limitsView shows remaining and the next tier`
  - `crossing the receive threshold opens one case and still credits`
  - `a send credit does not count toward the receive threshold`
  - `a cash-out refund linked to its payout does not count toward the receive threshold`
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Phase 3 and 4 tests must stay green. Expected: pass.
- [ ] **Step 4:** Commit `feat(limits): one money-out block, a limits view and a receive threshold`.

### Task 7b: Tier 2 needs NIN and BVN

**Gate:**
- Start only after Task 7's fix round has closed: this task edits `verifyId.ts`, `verifyDocument.ts`, `documentPoll.ts`, `limits.ts` and `country.ts` from Tasks 5, 6 and 7.
- Run 7b before 7c.
- First run `ls packages/persistence/migrations` (R12). If a migration later than `0027_compliance.sql` exists, renumber `0028` and `0029` to the next two free numbers, in the same order, and rename `migration0028.test.ts` and `migration0029.test.ts` and every mention in 7b, 7c and D15 to match.

**Files:**
- Create:
  - `packages/persistence/migrations/0028_tier2_nin_bvn.sql`
  - `packages/persistence/src/migration0028.test.ts`
  - `packages/domain/src/compliance/confirm.ts` (+ test)
- Modify:
  - `packages/contracts/src/api.ts`: `IdConfirmation`, `FieldMatch`; `TestKycIdentityBody` gains `dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()`
  - `packages/contracts/src/config.ts` (+ test)
  - `packages/ports/src/providers.ts`, `packages/ports/src/repos.ts`
  - `packages/persistence/src/schema/compliance.ts`, `packages/persistence/src/repos/complianceRepo.ts` (+ test)
  - `packages/fakes/src/fakeKyc.ts`, `packages/fakes/src/conformance/kyc.ts`, `packages/application/src/compliance/unconfiguredKyc.ts` (+ tests)
  - `packages/domain/src/compliance/tiers.ts`, `packages/domain/src/index.ts` (+ test)
  - `packages/application/src/compliance/verifyId.ts`, `verifyDocument.ts`, `documentPoll.ts`, `country.ts`, `notices.ts` (`complianceNotice` builds `idName`, `idNames` and `nextAsk`; `CompliancePayload` gains `refusedKind`) and `limits.ts` (`verifyHint`, the T2 label) (+ tests)
  - `packages/application/src/payouts/quote.ts`, `packages/application/src/transfers/quote.ts` and `packages/application/src/transfers/withdrawAddresses.ts`: the `verifyHint` callers pass `missingIds` (below)
  - `packages/contracts/src/notifications.ts` (+ test): `verification_review` branches on `refusedKind`, and `limit_reached` reads `nextAsk` (placeholder lines marked `// COPY: Task 11`)
  - `packages/application/src/compliance/index.ts`: stop exporting `ID_NAMES_JOINED` and `TIER_LABELS`; export `tier2IdsPhrase`, `tierLabels`, `IN_REVIEW_CASES` and `ID_CALLS_PER_DAY`
  - `apps/worker/src/handlers/notifyCompliance.ts` (+ test): only its payload parser, whose `KINDS` gains `"nin_bvn"` and which accepts `refusedKind`. The copy is built in `complianceNotice`. `apps/api/src/routes/testing.ts`
  - `tools/ops/src/kyc-decide-cli.ts` (+ `cli.test.ts`): print the verdict and open case kinds. `cli.test.ts`'s `verifyTier2` setup (the screen-review case for `kyc:decide approve on a screen review raises to tier 2`) moves to `{ nin, bvn }`
  - `tools/ops/src/cli.ts` (`runIdRelease`, `RELEASE_USAGE`) and `tools/ops/src/id-release-cli.ts` (its usage comment) (+ `cli.test.ts`): `id:release` frees the whole pair (R9)
  - Every hand-built `feature_flags` or `risk_settings` fixture. Find them with `git grep -l tier2Enabled` and `git grep -l recoveryHoldSeconds`; the new keys are required, as in Task 1.

**Interfaces:**
- **Migration `0028_tier2_nin_bvn.sql`:**
  - New config versions in the `0020` pattern, keeping owner-set values: `feature_flags` gains `tier2RequiresBvn: true`, and `risk_settings` gains `bvnMinConfidence: 90`.
  - `ALTER TABLE identity_checks ADD COLUMN pair_check_id uuid REFERENCES identity_checks (id)`.
    - `CHECK (pair_check_id IS NULL OR (kind = 'bvn' AND purpose = 'tier2'))`.
    - `CREATE UNIQUE INDEX identity_checks_pair_idx ON identity_checks (pair_check_id) WHERE pair_check_id IS NOT NULL`.
    - No UPDATE grant: it is set at insert only, since 0027 grants `UPDATE (status, decided_at)` only.
  - `ALTER TABLE identity_checks ADD COLUMN confirm_verdict text CHECK (confirm_verdict IN ('match', 'partial', 'no_match'))`, with `CHECK (confirm_verdict IS NULL OR pair_check_id IS NOT NULL)`. Set at insert only, on the BVN row, when `confirmId` answered `ok`.
  - `compliance_cases`: drop `compliance_cases_kind_check` and add it again with `'id_review'` included.
- **Config:** `featureFlagsShape.tier2RequiresBvn: z.boolean()` and `riskSettingsShape.bvnMinConfidence: z.number().int().min(50).max(100)`.
- **Ports:**
  - `KycProvider.confirmId` and `KycManifest.confirmKinds`, as D1.
  - `IdentityCheck.pairCheckId: string | null` and `IdentityCheck.confirmVerdict: "match" | "partial" | "no_match" | null`. Every existing `insertCheck` caller passes `null` for both.
  - `CaseKind` gains `"id_review"`.
  - `ComplianceRepo.pairOf(checkId): Promise<IdentityCheck | null>` returns the BVN row whose `pair_check_id` is `checkId`, with the number opened.
  - `ComplianceRepo.hasApprovedTier3Document(userId): Promise<boolean>`: true when the user has an `identity_checks` row with `kind = 'document'`, `purpose = 'tier3'` and `status = 'approved'` (R3).
  - `countChecksSince` counts only rows with `pair_check_id IS NULL` (D6: tries, not calls). Its signature is unchanged.
- **Domain:**
  - `confirmVerdict(c: IdConfirmation, minConfidence: number): "match" | "partial" | "no_match"`:
    - **match**: both names match with confidence ≥ `minConfidence`, and `dob?.match === true`.
    - **no_match**: neither name matches **and** `dob` is present and does not match.
    - **partial**: anything else. That includes a null confidence and a null `dob`, so a spelling difference alone is never `no_match`.
  - `missingTier2Ids(s: { hasBvn: boolean; hasNin: boolean }, requiresBvn: boolean): Array<"nin" | "bvn">`, NIN first.
    - With the flag on, it lists each kind not on file.
    - With the flag off, it is `[]` if either ID is held, else `["nin"]`.
  - `tierFor(f: { tier2Check: boolean; tier2IdsComplete: boolean; documentApproved: boolean; hasAddress: boolean }): 1 | 2 | 3` (R3). The new field is required, so the compiler finds every caller.
    - With `tier2IdsComplete` false the answer is at most 2.
    - Its JSDoc says `tier2Check` is true once Tier 2 was granted under the rules of its time: callers pass `profile.tier >= 2` or a just-applied pair.
    - `tier2IdsComplete` is `missingTier2Ids(kycStatus, tier2RequiresBvn).length === 0`, read inside the caller's transaction after any number it stores.
    - `documentApproved` is `hasApprovedTier3Document(userId)`, except in `approveDocument`, where it is the check being approved.
    - The callers are `applyTier2` (`verifyId.ts`) and `approveDocument` (`documentPoll.ts`, reached from the poll and from `settleCheck`). Nothing lowers a tier for a missing ID.
- **Country config (`country.ts`):**
  - `tier2IdsPhrase(requiresBvn: boolean): string` gives "NIN and BVN", or "NIN" when the flag is off.
  - `tierLabels(requiresBvn): Record<1 | 2 | 3, string>` replaces `TIER_LABELS`.
  - `ID_NAMES_JOINED` is removed, and its callers use the phrase. The callers are `complianceNotice` (`notices.ts`), `tierRequired` (`verifyDocument.ts`), and `tierOff()` and the VALIDATION copy in `verifyId.ts`. The VALIDATION copy names the ID that failed with `ID_NAMES[kind]` ("A BVN is 11 digits."), not the phrase.
- **`verifyTier2(deps: VerifyIdDeps, userId: string, i: { nin: string; bvn: string | null }): Promise<Outcome<{ tier: 2 | 3 } | { review: true }>>`.** It replaces the `{ kind, number }` input. Steps, in order:
  1. `tier2Enabled` (TIER_OFF). Read `tier2RequiresBvn` and `bvnMinConfidence`.
  2. If the user is at Tier 2 or above and `missingTier2Ids(kycStatus, requiresBvn)` is empty → `ok({ tier })`, and nothing happens.
  3. VALIDATION when any of these holds:
     - `nin` is not 11 digits;
     - `bvn` is null while required;
     - `bvn` is given and is not 11 digits;
     - `bvn === nin`.
  4. If `"nin" ∉ kyc.manifest.idKinds`, or a BVN is given and `"bvn" ∉ kyc.manifest.confirmKinds` → VERIFICATION_UNAVAILABLE, with `detail.kind` = the first kind it cannot answer (NIN first). The copy is `notOffered()`, "We can't check this right now. Your balance is safe.", which promises no retry (R6). This comes before the guard, so nothing is spent.
  5. An open `person_screen`, `document_review` or `id_review` case → VERIFICATION_IN_REVIEW. `verifyId.ts`'s private `IN_REVIEW` set is renamed `IN_REVIEW_CASES`, gains `id_review` and is exported. `verifyDocument.ts` deletes its own `IN_REVIEW` and imports it.
  6. The in-flight guard, with `LOOKUP_GUARD_MS` raised to `60_000` (its JSDoc: longer than the three 10 s deadlines of a try plus database time; the busy copy becomes "Wait a minute and try again."), then the try cap: `countChecksSince(...) >= ID_LOOKUPS_PER_DAY` → RATE_LIMITED. `ID_LOOKUPS_PER_DAY` stays 3 and now means tries (D6).
     - `rateLimited()` no longer interpolates `ID_LOOKUPS_PER_DAY`: "You've used today's tries. You can try again after midnight, Lagos time. …" It is used for the try cap only.
     - The call budget has its own `callsUsed()` copy (D6), because its window is a rolling 24 h.
  7. **A number the user already holds (R4, R13).** This runs after the guard and the cap, so every guess is bounded.
     - Each kind **given in the input** that the user holds must get `idNumberMatches` = `match`. NIN is checked first.
     - With `bvn: null` (flag off), a held BVN is not compared and is left as it is.
     - On `differs`, a NIN row `mismatch` is written (the typed NIN, `providerRef` null, no BVN row). It counts as a try, and no call is made.
     - The answer is ID_MISMATCH with `detail = { kind, reason: "held" }` and its own copy: "That isn't the {BVN|NIN} already on your account. Your balance and limits are unchanged." It never uses the name-mismatch copy.
     - This is how a one-ID Tier 2 user completes the pair: they type the held number again.
  8. **Calls.**
     - Spend the try's `kyc:calls:{userId}` events before any call, one per call it will make (D6): two single-bucket `consumeRate` calls with a BVN, one without. A refused event is RATE_LIMITED with `callsUsed()` and no call. An event already spent stays spent.
     - Then `lookupId({ kind: "nin" })`, then `namesMatch` against the bank names.
     - If a BVN is given, `confirmId({ kind: "bvn", number, name, dob })` with the NIN record's name and date of birth.
     - **A BVN answer of `rejected` or a `no_match` verdict is final (R1).** Rows are written, the try counts, and `screenPerson` is not called, so no `person_screen` case can open for it.
     - Otherwise (`match`, `partial`, or no BVN with the flag off) `screenPerson` with the NIN record, then decide as the table below.
  9. Apply: `applyTier2`'s transaction claims and stores every number in the try and marks the rows `matched`. It raises the tier only if `tierFor` is above the current one, fed `tier2IdsComplete` and `hasApprovedTier3Document` (R3). So a Tier 2 user with an approved document who adds the missing ID rises to 3. `identity_verified` is enqueued only when the tier rose.
- **Rows and answers.** A NIN row records the outcome of the whole try and is the only row that counts as a try. The BVN row has `pairCheckId` = the NIN row's id and `confirmVerdict` = the verdict (null when refused), and is inserted in the same transaction. Every call spends the call budget whether or not a row is written.

  | Outcome | NIN row | BVN row | Answer |
  |---|---|---|---|
  | held number differs (step 7) | `mismatch` | — | ID_MISMATCH, `detail.kind` = the differing kind, `detail.reason` "held": "That isn't the {BVN\|NIN} already on your account."; no call (R4) |
  | NIN lookup `unknown` or throws | — | — | VERIFICATION_UNAVAILABLE, `detail.kind` "nin" (no try counted; the try's events stay spent: two with a BVN) |
  | NIN refused | `not_found` | — | ID_NOT_FOUND, `detail.kind` "nin" |
  | NIN name ≠ bank name | `mismatch` | — | ID_MISMATCH, `detail.kind` "nin" |
  | BVN `unknown` or throws (timeout, 5xx, network, our account's 401/402/403/429, a 408 or 424, or a 4xx whose body is not JSON; Task 15) | — | — | VERIFICATION_UNAVAILABLE, `detail.kind` "bvn" (no try counted; two calls spent) |
  | BVN refused (any other answered 4xx with a JSON body; Task 15) | `mismatch` | `not_found` | ID_NOT_FOUND, `detail.kind` "bvn"; final: counted, no screen, no case (R1) |
  | `no_match` | `mismatch` | `mismatch` | ID_MISMATCH, `detail.kind` "bvn": "That BVN doesn't belong to the person on that NIN, so we couldn't verify it. If your BVN and NIN records differ, email support@settleme.cash. Your balance and limits are unchanged."; final: counted, no screen, and no case of any kind, because an automatic case would make it an oracle (R1, R5) |
  | screen `unknown` (reached only after a NIN match and a BVN `match` or `partial`, or no BVN with the flag off) | — | — | VERIFICATION_UNAVAILABLE, no `detail.kind` (no try counted). A final BVN answer never reaches the screen, so it can never become uncounted this way (R1) |
  | `match` (or no BVN, flag off), screen `review` or `blocked` | `screen_review` | `screen_review` | `{ review: true }`; a `person_screen` case, subject = the NIN row id; `verification_review` |
  | `partial`, screen `clear` | `review` | `review` | `{ review: true }`; an `id_review` case, subject = the NIN row id; `verification_review` |
  | `partial`, screen `review` or `blocked` | `screen_review` | `screen_review` | `{ review: true }`; **both** an `id_review` and a `person_screen` case, subject = the NIN row id; one `verification_review` |
  | `match` (or no BVN, flag off), screen `clear` | `matched` | `matched` | `ok({ tier })` |
  | apply: a number is `taken` | `mismatch` | `mismatch` | ID_IN_USE, `detail.kind` = the taken kind; nothing claimed |

  `ID_NOT_FOUND`, `ID_MISMATCH`, `ID_IN_USE` and `VERIFICATION_UNAVAILABLE` gain `detail.kind` (`"nin"` or `"bvn"`). The one exception is the screen `unknown`, which carries no `detail.kind` (R6). `ID_MISMATCH` for a held number also carries `detail.reason: "held"` (R4). There are no new error codes.
- **`applyTier2(deps, checkId)`** keeps its signature and accepts either row of a pair. It resolves the anchor: a BVN row's `pairCheckId`, or the NIN row plus its `pairOf`. It claims both numbers in one transaction, under `lockCashoutProfile`. It is idempotent on the NIN row's `matched` status. In `apply(fresh = false)` the stored-status check accepts `review` as well as `screen_review`. A row with no pair (a NIN alone, flag off) applies as before.
- **`settleCheck`** (`documentPoll.ts`) also accepts an ID check in `review`, purpose `tier2`. **It first resolves the anchor** (the NIN row: the given row, or its `pairCheckId`), and on approve and reject alike uses the anchor's id for:
  - finding and closing cases: `closeCasesOf` closes `id_review` cases too, and closes every open case of the anchor in the one decision;
  - the matched-retry guard: `caseExists(idUser, k, anchor.id)` for `k` in `person_screen` or `id_review`;
  - `audited(action, anchor.id)` and the audit's `subjectId`;
  - the refusal key `verification_review:{anchor.id}:refused`.
  
  Approve calls `applyTier2(anchor.id)`. Reject marks both rows `rejected`. The audit actions are unchanged. Approving or rejecting by the BVN id and then by the NIN id is one decision and one audit row.
- **`approveDocument`** (`documentPoll.ts`, a `tier3` check, reached from the poll and from `settleCheck`), per R3:
  - The check is approved and recorded, and its cases are closed, as before.
  - The tier comes from `tierFor({ tier2Check: profile.tier >= 2, tier2IdsComplete, documentApproved: true, hasAddress })`, with `tier2IdsComplete` read from `kycStatus` and the `tier2RequiresBvn` flag in force at the decision.
  - So a document that was pending when the flag was turned on does not raise a one-ID user past Tier 2. No `identity_verified` is sent then, because the tier did not rise. `GET /v1/verify` shows the missing ID (Task 10).
- **`ops kyc:decide`** prints, before it acts on a pair, the BVN row's `confirmVerdict` and every open case kind of the anchor. Closing one case with `case:close` never applies a pair: only `kyc:decide` does.
- **`ops id:release`** (R9): `pnpm ops:id:release <username> [--kind bvn|nin] --note <text> --yes`.
  - By default it releases every Tier 2 ID the user holds (NIN and BVN) in its one transaction, so an impersonator who verified someone's pair frees both numbers in one run.
  - `--kind` releases that kind only, as before.
  - A positional kind is a usage error.
  - The audit action names what was released: `id:release:nin`, `id:release:bvn` or `id:release:nin+bvn`.
  - A user holding none of the IDs asked for is refused, and nothing changes.
- **`submitTier3`:** if `missingTier2Ids(kycStatus, tier2RequiresBvn)` is non-empty, the answer is TIER_REQUIRED, with `detail.missingIds` = the kinds joined by a comma (for example `"bvn"`) and the words "Add your BVN first, then your ID document. Your balance and limits are unchanged." (names from `ID_NAMES`).
- **`verifyHint`** (`limits.ts`) gains an input, `missingIds: Array<"nin" | "bvn">` (`missingTier2Ids(kycStatus, tier2RequiresBvn)`). Its callers read `kycStatus` only when they build a refusal.
  - A user at Tier 2 or above with `missingIds` non-empty gets **no hint** (an empty record). Tier 3 waits for the missing ID, and D20 never asks for it in a money flow.
  - A user at Tier 1 gets `detail.verifyIds` = `"nin,bvn"`, or `"nin"` with the flag off, whichever tier the hint names. When it names Tier 3 (Tier 2's daily limit can't hold the amount), the web line is "Verify your NIN and BVN, then add an ID document, to raise it to $X a day".
  - A Tier 2 user's Tier 3 hint carries no `verifyIds`, and the web line is "Add an ID document to raise it to $X a day".
  - `limitsView` labels come from `tierLabels(flags.tier2RequiresBvn)`.
- **Notices:**
  - `CompliancePayload` `identity_verified.kind` gains `"nin_bvn"` for a pair. The worker parser's `KINDS` (`notifyCompliance.ts`) accepts it.
  - `CompliancePayload` `verification_review` gains `refusedKind?: "document" | "id" | "id_pair"`, set wherever `refused: true` is set:
    - `"document"` for a document check, from the poll's `rejected` and from `settleCheck` reject;
    - `"id_pair"` for an ID check whose anchor has an `id_review` case (open, or closed by this decision);
    - `"id"` for any other ID check (a person-screen review).
    - The worker parser accepts it. A refused payload without it (queued before this task) renders as `"document"`, as today.
  - The copy is built in `complianceNotice` (`packages/application/src/compliance/notices.ts`), which already reads `feature_flags`:
    - `idName` for `identity_verified` is `tier2IdsPhrase(true)` when the kind is `"nin_bvn"`, else `ID_NAMES[kind]` or `DOCUMENT_NAME` as now;
    - `verification_review` passes `refusedKind` into the render data, and `renderVerificationReview` (`contracts/notifications.ts`) has one refused variant per kind. Their words are placeholders marked `// COPY: Task 11`: only the `"document"` variant talks about photos.
    - `limit_reached`'s `idNames` is `tier2IdsPhrase(flags.tier2RequiresBvn)`, replacing `ID_NAMES_JOINED`. It names the Tier 2 row.
    - `limit_reached` gains `nextAsk`: "Verify your {idNames}" when `nextTier` is "2", and "Add an ID document" when it is "3". `renderLimitReached` writes "{nextAsk} to raise it to ${t_next} a day" in place of "Verify your {idNames} to raise it…".
    - For a user at Tier 2 or above missing a Tier 2 ID, `nextTier` is "" (the email asks for nothing and says when the limit resets), as `verifyHint` does.
  - The worker handler itself changes no copy.
- **Fake (`createFakeKyc(opts: { db?; store?; idKinds?: Array<"bvn" | "nin">; confirmKinds?: Array<"bvn"> })`):**
  - The manifest is `{ provider: "fake", idKinds: opts.idKinds ?? ["bvn", "nin"], confirmKinds: opts.confirmKinds ?? ["bvn"], documents: true }`. The two options exist so tests can build a vendor that cannot answer a kind (R13).
  - `setIdentity(kind, number, name, dob: string | null = "1990-01-01")`, and `lookupId` returns the stored `dob`. Because every identity gets the same default dob, a test or e2e that wants "another person" (`no_match`) sets the BVN identity with different first and last names **and** a different dob, or uses `setConfirmation` with all three fields false.
  - `confirmId` behaves as follows:
    - a number ending `99` → `unknown`;
    - an unset BVN → `rejected("NOT_FOUND")`;
    - an override from `setConfirmation(number, c: IdConfirmation)` is returned as set;
    - otherwise each name field is `{ match: <case-insensitive trimmed equality>, confidence: match ? 100 : 0 }`, and `dob` is `{ match: <equal>, confidence: null }`, or `null` if either side is null.
  - `clearConfirmation(number)` undoes the override (the `afterEach` rule from Task 2).
  - The test route `POST /v1/_test/kyc/identity` passes `dob` through.
- **Unconfigured:** `confirmId` → `unknown`, and `confirmKinds: []`.
- **Conformance:**
  - `kycConformance` adds "confirmId is a well-formed Outcome, and an ok has boolean firstName.match and lastName.match".
  - It adds the optional control `setConfirmTimeout?(): Promise<string>` (returns a BVN whose confirmation times out) → "a confirmation that times out is unknown, never ok".
  - It adds "manifest.confirmKinds is a subset of ["bvn"]".
- **Existing Tier 2 users with one ID** keep their tier, and no migration touches `users.tier`. `GET /v1/verify` reports `missing` (Task 10). Settings › Verify and the recovery check-up show "Add your {missing}". Completing it runs the same `verifyTier2` and leaves the tier unchanged, unless an approved Tier 3 document is on file: then the tier rises to 3 (R3). Tier 3 users missing an ID keep Tier 3 the same way (R2).

- [ ] **Step 1: Write failing tests:**
  - **domain** (`confirm.test.ts`, `tiers.test.ts`), with `const m = (match: boolean, confidence: number | null = match ? 100 : 0) => ({ match, confidence })`:
    ```ts
    expect(confirmVerdict({ firstName: m(true), lastName: m(true), dob: m(true, null) }, 90)).toBe("match");
    expect(confirmVerdict({ firstName: m(true, 85), lastName: m(true), dob: m(true, null) }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(true, null), lastName: m(true), dob: m(true, null) }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(false), lastName: m(true), dob: m(true, null) }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(true), lastName: m(true), dob: m(false, null) }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(true), lastName: m(true), dob: null }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(false), lastName: m(false), dob: null }, 90)).toBe("partial");
    expect(confirmVerdict({ firstName: m(false), lastName: m(false), dob: m(false, null) }, 90)).toBe("no_match");
    expect(missingTier2Ids({ hasBvn: true, hasNin: false }, true)).toEqual(["nin"]);
    expect(missingTier2Ids({ hasBvn: false, hasNin: true }, true)).toEqual(["bvn"]);
    expect(missingTier2Ids({ hasBvn: false, hasNin: false }, true)).toEqual(["nin", "bvn"]);
    expect(missingTier2Ids({ hasBvn: true, hasNin: false }, false)).toEqual([]);
    expect(missingTier2Ids({ hasBvn: false, hasNin: false }, false)).toEqual(["nin"]);
    expect(tierFor({ tier2Check: true, tier2IdsComplete: true, documentApproved: true, hasAddress: true })).toBe(3);
    expect(tierFor({ tier2Check: true, tier2IdsComplete: false, documentApproved: true, hasAddress: true })).toBe(2);
    expect(tierFor({ tier2Check: true, tier2IdsComplete: false, documentApproved: false, hasAddress: false })).toBe(2);
    expect(tierFor({ tier2Check: false, tier2IdsComplete: true, documentApproved: true, hasAddress: true })).toBe(1);
    ```
    The existing `tierFor` cases in `tiers.test.ts` gain `tier2IdsComplete: true`.
  - **contracts and persistence:**
    - `tier2RequiresBvn and bvnMinConfidence are required, and bvnMinConfidence stays within 50 to 100`
    - `the migration adds tier2RequiresBvn and bvnMinConfidence and keeps owner-set values` (`migration0028.test.ts`)
    - `a BVN row stores its pair and verdict, and pairOf finds it`
    - `countChecksSince skips paired rows`
    - `the app role cannot change pair_check_id`
    - `a pair is only allowed on a tier2 BVN row`
    - `an id_review case opens`
    - `hasApprovedTier3Document sees only an approved tier3 document of that user`: false for a pending or rejected `tier3` document, for an approved `recovery` document and for another user's approved document; true once the user's own `tier3` document is approved
  - **fakes:**
    - `createFakeKyc takes idKinds and confirmKinds`: `createFakeKyc({ db, idKinds: ["nin"], confirmKinds: [] }).manifest` has exactly those, and the defaults stay `["bvn", "nin"]` and `["bvn"]`
    - `fake confirmId matches the same person`
    - `a different first name confirms as a partial match`
    - `a BVN ending 99 confirms unknown`
    - `an unset BVN confirms NOT_FOUND`
    - `unconfigured kyc confirmId is unknown with no confirmKinds`
    - The conformance suites run against both.
  - **application** (`verifyId.test.ts`). The Task 5 tests move to the new input, renamed where shown.
    - **The guard and the clock.** The in-flight guard refuses any second try by the same user within 60 s. So every test that makes more than one try for one user moves the test clock at least 61 s before each later try, staying inside one Lagos day, unless the test is about the guard itself. A refusal is asserted by its exact message, never by the code alone.
    - **What becomes of each Task 5 test:**
      - `a matching BVN raises the tier and sends identity_verified` → renamed `a NIN and BVN of the same person raise the tier and send identity_verified` (below)
      - `a NIN works the same` → renamed `with tier2RequiresBvn off a NIN alone raises the tier` (below)
      - `a mismatched name is ID_MISMATCH and the tier stays 1` → edited in place (below)
      - `a number verified on another account is ID_IN_USE` → removed, replaced by `a NIN or BVN verified on another account is ID_IN_USE and neither is claimed` (below)
      - `an unknown lookup spends no attempt` (Review Focus 5) → edited in place: a NIN ending `99` with a BVN gives VERIFICATION_UNAVAILABLE, `countChecksSince` = 0, and the try's two `kyc:calls` events stay spent
      - `screening review holds the tier and records nothing` (Review Focus 4) → edited in place: a NIN and BVN of the same person with a flagged surname; both rows `screen_review`, one `person_screen` case on the NIN row id, no `verified_ids` row, tier 1, and a retry is VERIFICATION_IN_REVIEW with zero new `lookupId` or `confirmId` calls
      - `applyTier2 on a screen_review check raises the tier once` → edited in place on that pair: called twice, one `verified_ids` row per kind and one `identity_verified`
      - `a fourth lookup in one Lagos day is RATE_LIMITED` → removed, replaced by `a fourth Tier 2 try in one Lagos day is RATE_LIMITED` (below)
      - `document checks do not count toward the lookup cap` → renamed `document checks do not count toward the try cap`, otherwise unchanged
      - `a tier 3 user verifying again gets ok with tier 3` → edited in place per R2 (below)
      - `tier2Enabled off is TIER_OFF` → edited in place: the new input, and the copy names `tier2IdsPhrase`
      - `the number never appears in logs` → edited in place (below)
      - The handler, `withdraw_address_added` and `NOT_ME_TOKEN_SECRET` tests are unchanged.
    - `a NIN and BVN of the same person raise the tier and send identity_verified` (was "a matching BVN…"): tier 2, two `verified_ids` rows (`nin`, `bvn`), both checks `matched`, the BVN row's `pairCheckId` = the NIN row id, and one `identity_verified` with kind `nin_bvn`
    - `with tier2RequiresBvn off a NIN alone raises the tier` (was "a NIN works the same"): one `verified_ids` row, and `confirmId` is never called
    - `with tier2RequiresBvn on a missing BVN is VALIDATION and nothing is called`
    - `a mismatched name is ID_MISMATCH and the tier stays 1`: the NIN name differs from the bank name, `detail.kind` "nin", and `confirmId` is never called
    - `a BVN of another person is ID_MISMATCH`: the BVN identity is set with a different first name, last name **and** dob (`setIdentity`'s `dob` argument; the default dob would make it `partial`). Both rows `mismatch`, `detail.kind` "bvn", tier 1, `countChecksSince` = 1, `screenPerson` is never called, no compliance case of any kind is open, and the message is exactly "That BVN doesn't belong to the person on that NIN, so we couldn't verify it. If your BVN and NIN records differ, email support@settleme.cash. Your balance and limits are unchanged." (R1, R5)
    - `an unknown BVN is ID_NOT_FOUND and counts as one try`: `countChecksSince` = 1, `screenPerson` never called, and no compliance case is open (R1)
    - `a final BVN answer stays counted while screening is down`: with the fake screen answering `unknown` for everyone, a `no_match` BVN and then a not-found BVN are ID_MISMATCH and ID_NOT_FOUND, never VERIFICATION_UNAVAILABLE, and `countChecksSince` = 2 (R1)
    - `a BVN that only partly matches opens an id_review case and holds the tier`:
      - `ok({ review: true })`, both rows `review`, one open `id_review` case whose subject is the NIN row id, and one `verification_review` row;
      - no `verified_ids` row;
      - a retry is VERIFICATION_IN_REVIEW, with zero new `lookupId` or `confirmId` calls.
    - `a BVN match below bvnMinConfidence is held for review`: an override with name confidence 85
    - `an unknown BVN confirmation spends no try but spends two calls`: a BVN ending `99` gives VERIFICATION_UNAVAILABLE with `detail.kind` "bvn", `countChecksSince` = 0, and two `kyc:calls:{userId}` events (R6)
    - `an unknown NIN lookup names the NIN`: a NIN ending `99` gives VERIFICATION_UNAVAILABLE with `detail.kind` "nin", and `confirmId` is never called (R6)
    - `repeated unknown confirmations stop at the daily call cap`: five tries with a BVN ending `99` (10 calls), the test clock moved 61 s before each later try; then a sixth is RATE_LIMITED with zero provider calls and the message exactly "You've reached the most checks we can run for you in a day. Try again in 24 hours. Your balance and limits are unchanged. Getting paid is never paused by a limit."
    - `the call budget refusal has its own copy`: with 9 `kyc:calls:{userId}` events already spent, a NIN and BVN try is RATE_LIMITED with zero provider calls, `countChecksSince` = 0, and the message is exactly "You've reached the most checks we can run for you in a day. Try again in 24 hours. Your balance and limits are unchanged. Getting paid is never paused by a limit." (R13)
    - `a partial BVN with a screen hit opens both cases`: both rows `screen_review`, an open `id_review` and an open `person_screen` case on the NIN row id, and the BVN row's `confirmVerdict` "partial"
    - `a partial BVN with a screen hit cannot be applied by approving the screen case alone`: `case:close` on the `person_screen` case leaves tier 1 and no `verified_ids`; `kyc:decide approve` on the NIN id then closes the `id_review` case too and raises to tier 2
    - `a slow try still blocks a parallel try`: hold the first try inside `screenPerson` (a wrapped fake that awaits a test promise) with the test clock moved 31 s, as if its three calls each ran to their 10 s deadline plus database time; a second try then is RATE_LIMITED ("Wait a minute…") with zero calls
    - `the daily limit copy names no number`: the RATE_LIMITED message is exactly "You've used today's tries. You can try again after midnight, Lagos time. Your balance and limits are unchanged. Getting paid is never paused by a limit."
    - `a NIN or BVN verified on another account is ID_IN_USE and neither is claimed`: two cases, one with the NIN taken and one with the BVN taken
    - `applyTier2 on an id_review pair claims both numbers once`: called with the BVN row id and then the NIN row id, it gives one `verified_ids` row per kind and one `identity_verified`
    - `kyc:decide approve on an id_review case raises to tier 2` and `kyc:decide reject on an id_review pair rejects both checks and closes the case` (`documentPoll.test.ts`)
    - `kyc:decide by the BVN id then the NIN id is one decision`: the `id_review` case (subject = NIN row id) closes on the first call, one audit row, one refusal key on reject; the second call answers the same and writes nothing
    - `a fourth Tier 2 try in one Lagos day is RATE_LIMITED` (replaces "a fourth lookup…"): after 3 full tries (6 rows, 3 of them NIN rows), the test clock moved 61 s before each later try, the 4th is refused with the message exactly "You've used today's tries. You can try again after midnight, Lagos time. Your balance and limits are unchanged. Getting paid is never paused by a limit.", and the `lookupId` call count stays 3
    - `a BVN row never counts as a try`: `countChecksSince` after one full try is 1
    - `a tier 2 user with only a BVN adds a NIN and keeps tier 2`: seed tier 2 with a `users_kyc` BVN and post the same BVN → `ok({ tier: 2 })`, a `nin` `verified_ids` row, and no `identity_verified`
    - `a tier 2 user's held number must be the one given` (R4): seed tier 2 with a `users_kyc` BVN, post a NIN and a different BVN → ID_MISMATCH with `detail` `{ kind: "bvn", reason: "held" }`, the message exactly "That isn't the BVN already on your account. Your balance and limits are unchanged.", zero provider calls, zero `kyc:calls` events, and `countChecksSince` = 1 (one NIN row `mismatch`, no BVN row)
    - `guesses at a held number stop at the daily cap` (R4): three different wrong BVNs from that user, the test clock moved 61 s before each later try, each ID_MISMATCH "held"; the fourth try is RATE_LIMITED with the message exactly "You've used today's tries. You can try again after midnight, Lagos time. Your balance and limits are unchanged. Getting paid is never paused by a limit.", and `idNumberMatches` is not reached (spy on the repo)
    - `a held-number guess waits for the in-flight guard` (R4): with the guard bucket already spent, a wrong held BVN is RATE_LIMITED ("Wait a minute…"), not ID_MISMATCH, and writes no row
    - `with the flag off a held BVN is left alone when no BVN is given` (R13): flag off, a tier 1 user seeded with a `users_kyc` BVN only (as `id:release --kind nin` would leave it, but not frozen) posts `{ nin, bvn: null }` → `ok({ tier: 2 })`, a `nin` `verified_ids` row, the BVN row in `users_kyc` unchanged, and `confirmId` never called
    - `a tier 3 user verifying again gets ok with tier 3` (Task 5 test, updated per R2): seed tier 3 with **both** a NIN and a BVN in `users_kyc` (and the same test once more with the flag off and only a NIN) → `ok({ tier: 3 })`, zero lookups, and no new checks
    - `a tier 3 user missing the BVN with the flag on verifies it and stays tier 3` (R2): seed tier 3 with a NIN only, flag on, post the held NIN and a BVN of the same person → `ok({ tier: 3 })`, one `lookupId` and one `confirmId` call, a `bvn` `verified_ids` row, and no `identity_verified`
    - `turning tier2RequiresBvn on lowers no one`: seed tier 2 with a NIN only, with the flag off, then turn it on → `getCashoutProfile` tier 2, `limitsView` tier 2, and `missingTier2Ids` = `["bvn"]`
    - `adding the missing BVN after an approved document raises to tier 3` (R3): a tier 2 user with a NIN only, an address and an approved `tier3` document check (flag on) posts the held NIN and a matching BVN → `ok({ tier: 3 })` and one `identity_verified` with kind `nin_bvn` and tier 3
    - `no kyc vendor answers VERIFICATION_UNAVAILABLE before the guard`: with `createFakeKyc({ db, confirmKinds: [] })`, two calls in a row both answer VERIFICATION_UNAVAILABLE (never RATE_LIMITED), with `detail.kind` "bvn" and the message exactly "We can't check this right now. Your balance is safe." (R6); with `idKinds: []` the same, with `detail.kind` "nin"
    - `the number never appears in logs`: now both numbers, and the NIN name
    - `tier 3 asks a one-ID tier 2 user for the missing ID first` (`verifyDocument.test.ts`): TIER_REQUIRED with `detail.missingIds` "bvn" and no provider call
    - `a document approved while the BVN is missing is recorded and leaves tier 2` (`documentPoll.test.ts`, R3): a tier 2 user with a NIN only and an address submits a `tier3` document with the flag off; the flag is turned on; the poll then sees `approved` → the check is `approved`, its cases are closed, the tier stays 2, no `identity_verified` is queued, and `hasApprovedTier3Document` is true
    - `kyc:decide approve on a tier3 document for a user missing the BVN leaves tier 2` (`documentPoll.test.ts`, R3): the same through `settleCheck`, with one audit row
    - `IN_REVIEW_CASES holds the three review kinds, and an open id_review also stops a Tier 3 submission` (`verifyDocument.test.ts`)
    - `the verify hint names the IDs Tier 2 asks for` (`limits.test.ts`): for a Tier 1 user, "nin,bvn" with the flag on and "nin" with it off, on a Tier 2 hint and on a Tier 3 hint alike; no `verifyIds` on a Tier 2 user's Tier 3 hint
    - `a tier 2 user missing an ID gets no verify hint` (`limits.test.ts`): flag on, a Tier 2 user with a NIN only, over the limit → `LIMIT_EXCEEDED` with `remainingUsd` and no `verifyTier`
    - `identity_verified for a pair names the NIN and BVN` (worker handler test: the parser accepts kind `nin_bvn`, and the sent email reads "NIN and BVN")
    - `limit_reached names the IDs Tier 2 asks for` (`complianceNotice` test): `idNames` "NIN and BVN" with the flag on, "NIN" with it off
    - `limit_reached asks for a document when the next tier is 3, and for nothing while an ID is missing` (`complianceNotice` and render tests): a Tier 2 user with both IDs gets `nextAsk` "Add an ID document"; a Tier 2 user with a NIN only (flag on) gets `nextTier` "" and an email with no "Raise my limit" link
    - `a rejected document's refusal is the document variant`, `a rejected screen-review ID check's refusal is the ID variant` and `a rejected id_review pair's refusal is the pair variant` (`documentPoll.test.ts`, with the render test in `contracts`): the payload's `refusedKind` is `"document"`, `"id"` and `"id_pair"`, and only the document variant mentions photos
    - `a refused payload without refusedKind renders the document variant` (worker handler test)
  - **ops** (`tools/ops/src/cli.test.ts`, R9):
    - `kyc:decide approve on a screen review raises to tier 2` (Review Focus 4) keeps its assertions. Its `verifyTier2` setup moves from `{ kind: "bvn", number }` to `{ nin, bvn }`, with both fake identities set (same name and dob) and the surname flagged; with the flag on, the old input would answer VALIDATION.
    - `id:release frees the number, drops the holder to tier 1 and freezes them` now passes `--kind bvn` instead of the positional kind, with the same assertions
    - `id:release of the NIN keeps the BVN matching` now passes `--kind nin`
    - `id:release with no kind frees both NIN and BVN`: a user holding both → no `verified_ids` rows left, `kycStatus` `{ hasBvn: false, hasNin: false, hasAddress: true }` (the address is copied back), tier 1, frozen, one audit row with action `id:release:nin+bvn`, and both numbers are then claimable by another user
    - `id:release with no kind frees the one ID a user holds`: action `id:release:bvn`
    - `id:release takes no positional kind`: `["bob", "bvn", "--note", "x", "--yes"]` exits 1 with the usage line, and nothing changes
    - The refusal test keeps its cases, with `--kind passport` as the bad kind.
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/domain --filter=@settle/contracts --filter=@settle/persistence --filter=@settle/fakes --filter=@settle/application --filter=@settle/worker --filter=@settle/tool-ops`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(compliance): Tier 2 asks for a NIN and a BVN of the same person`.

### Task 7c: Wallet sanctions list

**Gate:** start after Task 7b. Its migration is `0029` unless 7b's gate renumbered it (R12).

**Files:**
- Create:
  - `packages/persistence/migrations/0029_sanctions_list.sql`
  - `packages/persistence/src/migration0029.test.ts`
  - `packages/persistence/src/schema/sanctions.ts`: the drizzle tables `sanctionedAddresses` and `sanctionsListState`, which the repo is written against (R13)
  - `packages/persistence/src/repos/sanctionsRepo.ts` (+ test)
  - `packages/adapter-ofac/` (package `@settle/adapter-ofac`):
    - `src/source.ts` (`createOfacSdnSource`)
    - `src/parse.ts` (`extractDigitalCurrencyAddresses`)
    - `src/fixtures/sdn-sample.xml`: hand-built from the documented format and marked "from docs, verify on staging"
    - tests
  - `packages/application/src/screening/sanctionsList.ts` (`createSanctionsListScreening`, `joinScreening`) and `packages/application/src/screening/sanctionsRefresh.ts` (`refreshSanctionsList`, `normalizeSanctionedAddress`) (+ tests)
  - `packages/fakes/src/fakeSanctionsSource.ts`, `packages/fakes/src/conformance/sanctionsSource.ts`
  - `apps/worker/src/loops/sanctions.ts` (+ test): exports `createSanctionsRefresh` and `SANCTIONS_PASS_TIMEOUT_MS`. `worker.ts` imports them, as it imports `createKycPoll`, and `apps/worker/src/index.ts` does not re-export them.
- Modify:
  - `packages/ports/src/providers.ts`, `packages/ports/src/repos.ts` (`Repos.sanctions`)
  - `packages/persistence/src/schema/index.ts` (`export * from "./sanctions.js"`), `packages/persistence/src/uow.ts`
  - `packages/application/src/transfers/withdrawAddresses.ts` (`screenRefusal`: the copy for a list that is empty or stale, R6) (+ test)
  - `packages/contracts/src/config.ts` (+ test), plus the `risk_settings` fixtures
  - `packages/fakes/src/index.ts`, `packages/fakes/src/conformance/index.ts`
  - `packages/application/src/index.ts`: exports `createSanctionsListScreening`, `joinScreening`, `refreshSanctionsList`, `normalizeSanctionedAddress`, `addressFamily`, `SANCTIONS_MAX_AGE_MS`, `SANCTIONS_LIST_EMPTY` and `SANCTIONS_LIST_STALE`
  - `apps/worker/src/worker.ts`, `health.ts`, `types.ts`, `compose.ts` (+ tests, including `worker.test.ts`)
  - `apps/api/src/compose.ts` (+ test)
  - `tools/providerNames.test.ts`: add `ofac` to `NAMES`. It may appear only in `packages/adapter-ofac`, the composition roots and docs.
  - The workspace and `depcruise` path lists, wherever they name packages explicitly.

**Interfaces:**
- **Migration `0029_sanctions_list.sql`:**
  ```sql
  CREATE TABLE sanctioned_addresses (
    address  text PRIMARY KEY CHECK (
      address <> ''
      AND (address !~ '^0[xX]' OR address = lower(address))
      AND (address !~* '^(0x)?[0-9a-f]{40}$' OR address ~ '^0x[0-9a-f]{40}$')
    ),
    symbols  text[] NOT NULL CHECK (cardinality(symbols) > 0),
    sdn_uids integer[] NOT NULL
  );
  CREATE TABLE sanctions_list_state (
    id            smallint PRIMARY KEY CHECK (id = 1),
    last_modified text,
    digest        text,
    publish_date  text,
    address_count integer NOT NULL CHECK (address_count >= 1),
    evm_count     integer NOT NULL CHECK (evm_count >= 0 AND evm_count <= address_count),
    loaded_at     timestamptz NOT NULL,
    checked_at    timestamptz NOT NULL CHECK (checked_at >= loaded_at)
  );
  REVOKE ALL ON sanctioned_addresses, sanctions_list_state FROM PUBLIC;
  GRANT SELECT, INSERT, DELETE ON sanctioned_addresses TO settle_app;
  GRANT SELECT, INSERT ON sanctions_list_state TO settle_app;
  GRANT UPDATE (last_modified, digest, publish_date, address_count, evm_count, loaded_at, checked_at) ON sanctions_list_state TO settle_app;
  ```
  - It also adds a new `risk_settings` version with `sanctionsMinAddresses: 1000` and `sanctionsMaxDropPct: 20`, in the `0020` pattern. The 1,000 floor lives in config, not in the database CHECK, so a real delisting below it is recovered with `config:set`, not a release.
  - The third address CHECK means a 40-hex-digit EVM address can only be stored as `0x` plus lowercase (R8).
  - `evm_count` is the number of stored addresses in the `evm` family, for the per-family guard (R8).
  - `loaded_at` and `checked_at` are only ever written from the database's `now()`, never from a parameter (R7).
- **Config:** `riskSettingsShape.sanctionsMinAddresses: z.number().int().min(1)` and `riskSettingsShape.sanctionsMaxDropPct: z.number().int().min(1).max(100)`.
- **Port** (`providers.ts`):
  ```ts
  export type SanctionsListVersion = { lastModified: string | null; digest: string | null; publishDate: string | null };
  export type SanctionsEntry = { address: string; symbol: string; sdnUid: number };
  export interface SanctionsListSource {
    manifest: { provider: string };
    /**
     * `changed: false` when the source's validators equal `since`. 120 s deadline (the Global Constraints exception).
     * An aborted `signal` ends the call at once with `unknown` (R11).
     */
    fetchList(i: { since: SanctionsListVersion | null; signal?: AbortSignal }): Promise<Outcome<{ changed: false; version: SanctionsListVersion } | { changed: true; version: SanctionsListVersion; entries: SanctionsEntry[] }>>;
  }
  ```
- **Repo** (`SanctionsRepo`, `Repos.sanctions`). It is written against the drizzle tables in `schema/sanctions.ts`. **Every time is the database's (R7):** no method takes a `Date`, and freshness is computed in SQL.
  - `state(): Promise<{ version: SanctionsListVersion; addressCount: number; evmCount: number; loadedAt: Date; checkedAt: Date; ageMs: number } | null>`. `ageMs` is `extract(epoch from now() - checked_at) * 1000`, computed in the same query.
  - `isListed(address: string): Promise<boolean>`: an exact match on the stored form
  - `lockForRefresh(): Promise<void>`: `select pg_advisory_xact_lock(SANCTIONS_REFRESH_LOCK_ID)`, with `SANCTIONS_REFRESH_LOCK_ID = 7_401_033` (next to the migration lock `7_401_031` and the test template lock `7_401_032`). It is a transaction-level lock: it is released when the caller's transaction ends.
  - `replaceList(rows: Array<{ address: string; symbols: string[]; sdnUids: number[] }>, version: SanctionsListVersion, counts: { address: number; evm: number }): Promise<void>`: deletes every row, inserts the new rows and upserts the state row (`loaded_at = checked_at = now()`), inside the caller's transaction
  - `markChecked(): Promise<void>`: `checked_at = greatest(now(), loaded_at)`, so a database clock that steps back can never break the CHECK
- **`adapter-ofac`: `createOfacSdnSource({ fetch = globalThis.fetch, userAgent = "SettleSanctionsSync/1.0" })`.** `SDN_XML_URL = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML"`.
  - **Both requests take `AbortSignal.any([i.signal, AbortSignal.timeout(deadline)])`** when a signal is given, so the worker's stop cuts a download short (R11).
  - **HEAD first** (10 s), on the SLS host only. It never uses the S3 redirect target's headers or path date. The answer is `changed: false` only when the HEAD's `Last-Modified` is non-null and equals a non-null `since.lastModified`, and, when both carry a `Digest`, the digests are equal too. Anything else (a missing header on either side included) goes on to the GET.
  - **Otherwise a GET** with `redirect: "follow"` and a 120 s total deadline. Both requests send the `User-Agent` header.
  - **The version returned with `changed: true` is the SLS HEAD's** `Last-Modified` and `Digest`, never the final (S3) response's. When the HEAD carried a sha-256 `Digest`, the adapter hashes the downloaded bytes; on a mismatch it returns the entries with `lastModified` and `digest` null, so the next pass downloads again.
  - **The bytes are decoded with one `new TextDecoder("utf-8")`, `decode(chunk, { stream: true })` per chunk and a final `decode()`**, so a multi-byte character split across chunks is never corrupted.
  - **The text is stream-parsed by `extractDigitalCurrencyAddresses(chunks: AsyncIterable<string>): Promise<{ entries: SanctionsEntry[]; publishDate: string | null; complete: boolean }>`.** It must give the same answer whatever the chunk boundaries, including a tag, an attribute or an `idNumber` split across chunks.
    - Elements are matched by local name, with any namespace prefix.
    - Each `<sdnEntry>`'s `<uid>` becomes `sdnUid`.
    - Each `<id>` whose `<idType>` starts with "Digital Currency Address - " gives `symbol` (the rest of the idType, trimmed) and `address` (`<idNumber>`, trimmed).
    - `complete` is false if the closing root tag never came.
    - It uses no XML dependency.
  - **Errors:** a non-2xx answer, a timeout, an abort, a throw or `complete: false` → `unknown`. The adapter never answers `rejected`.
  - **CSV is never used**, because it truncates entries.
- **`normalizeSanctionedAddress(raw: string): string`** (R8):
  - Trim.
  - Any 40-hex-digit EVM address, with or without `0x` (`/^(0x)?[0-9a-f]{40}$/i`), becomes `"0x"` plus the 40 digits lowercased.
  - Any other string starting `0x` or `0X` is lowercased.
  - Everything else is stored exactly as listed (Tron, Solana, Bitcoin and the rest).
- **`addressFamily(stored: string): "evm" | "other"`**: `evm` when the stored form matches `/^0x[0-9a-f]{40}$/`.
- **`refreshSanctionsList(deps: { uow; log; reporter: ErrorReporter; source: SanctionsListSource }, signal?: AbortSignal): Promise<boolean>`.** It follows the poll contract: only a clean pass returns true. It takes no clock, because every time it writes is the database's (R7).
  1. Read `state()` in its own short read, then call `fetchList({ since: state?.version ?? null, signal })`. The download never runs inside a transaction. `unknown`, `rejected` or a throw → log `sanctions.fetch_unavailable` and return false. An aborted signal returns false without logging an error.
  2. Normalise, then merge by address. Symbols are unique and sorted, as are `sdnUids`. Count the total and the `evm` family.
  3. **One transaction for every write (R7):** `lockForRefresh()` first, then read `state()` **again inside it**. Two worker instances therefore never replace at once, and each guard reads the state it will replace.
     - `changed: false`, or a changed list whose version equals the re-read state's version (another instance just loaded it) → `markChecked()` and return true.
     - **Guards**, against the re-read state (R8). A refused list keeps the stored one. The total is refused below `risk_settings.sanctionsMinAddresses` (1,000) unique addresses, counted after normalising and merging, or when `count < floor(previous.addressCount * (100 - sanctionsMaxDropPct) / 100)`. The `evm` family is refused when the stored `evmCount` is above 0 and the new count is 0, or when `evm < floor(previous.evmCount * (100 - sanctionsMaxDropPct) / 100)`.
     - A refusal logs `sanctions.list_refused { count, previous, evm, previousEvm }`, calls `reporter.capture(new Error("sanctions list refused"), { count, previous, evm, previousEvm })`, and returns false.
     - Otherwise `replaceList(rows, version, { address, evm })`, then log `sanctions.loaded { count, evm, publishDate }` and return true.
- **`createSanctionsListScreening(deps: { uow; log }): Pick<ScreeningProvider, "manifest" | "screenAddress">`**, with manifest `{ provider: "sanctions-list", chains: ["base", "ethereum", "bsc", "solana"] }`. It takes no clock. `screenAddress({ chain, address })`:
  - `state()` null → `unknown(SANCTIONS_LIST_EMPTY)`, where `SANCTIONS_LIST_EMPTY = "sanctions list empty"`
  - `state.ageMs > SANCTIONS_MAX_AGE_MS` (48 h), read on the database clock (R7) → `unknown(SANCTIONS_LIST_STALE)`, where `SANCTIONS_LIST_STALE = "sanctions list stale"`
  - otherwise `isListed(normalizeSanctionedAddress(normalizeAddress(chain, address)))` → `blocked` or `clear`, checked against every symbol, so an address listed under ETH is blocked on base and bsc as well
  - a database error → `unknown`
- **`screenRefusal`** (`withdrawAddresses.ts`, R6): an `unknown` whose evidence is `SANCTIONS_LIST_EMPTY` or `SANCTIONS_LIST_STALE` is still SCREENING_UNAVAILABLE, but its copy is "We can't check this right now. {after}", with no "Try again shortly.", because it can last days. Any other `unknown` keeps the Phase 4 copy.
- **`joinScreening(person: Pick<ScreeningProvider, "screenPerson">, address: Pick<ScreeningProvider, "manifest" | "screenAddress">): ScreeningProvider`**, with `manifest` taken from `address`.
- **Fake (`createFakeSanctionsSource({ db?, store? })`):**
  - By default it answers version `{ lastModified: "fake-1", digest: null, publishDate: "12/07/2026" }` with 1,000 entries, `address = "0x" + (i + 1).toString(16).padStart(40, "0")`, `symbol "ETH"` and `sdnUid = i + 1`. The same `since` → `changed: false`.
  - Hooks: `setList(entries, version)`, `failNext("unknown" | "throw")` and `reset()`, in the fake store namespace `sanctions-source`.
  - A signal that is already aborted → `unknown` (R11).
  - `sanctionsSourceConformance(make, name, controls?)` checks three things:
    - the answer is a well-formed Outcome;
    - every entry has a non-empty address and symbol;
    - fetching again with the returned version answers `changed: false`.
- **Worker** (the `kyc` loop is the pattern):
  - `WorkerDeps.sanctionsSource: SanctionsListSource` (required) and `WorkerDeps.sanctionsIntervalMs?: number`, with `DEFAULTS.sanctionsIntervalMs = 3_600_000`. In `createWorker`, `const sanctionsMs = deps.sanctionsIntervalMs ?? DEFAULTS.sanctionsIntervalMs` (R13).
  - The test harness (`apps/worker/src/testing/harness.ts`) adds `sanctionsSource: createFakeSanctionsSource({ db })` to its base deps.
  - `pollEvery` gains an optional `timeoutMs` (default `handlerMs`), and its name union gains `"sanctions"`.
  - `apps/worker/src/loops/sanctions.ts` exports `SANCTIONS_PASS_TIMEOUT_MS = 180_000` and `createSanctionsRefresh(deps: WorkerDeps, signal: AbortSignal): () => Promise<boolean>`. Each pass calls `refreshSanctionsList({ uow, log, reporter, source: deps.sanctionsSource }, signal)`.
  - **Stopping (R11).** `createWorker` holds one `AbortController`. `stop()` sets `stopping`, calls `abort()`, wakes the sleepers, then awaits the loops. The loop is registered as `pollEvery("sanctions", "sanctions.refresh", createSanctionsRefresh(deps, stopper.signal), sanctionsMs, SANCTIONS_PASS_TIMEOUT_MS)`. A download in flight therefore ends at once with `unknown`, and `stop()` never waits the full 180 s. Only the short final transaction, if one has begun, is awaited.
  - The loop runs once at start-up and then every hour.
  - `HealthLoop` gains `"sanctions"`. `createHealthTracker`'s initial `last` record gains `sanctions: start`. The limits passed from `createWorker` gain `sanctions: 3 * sanctionsMs + SANCTIONS_PASS_TIMEOUT_MS` (about 3 h). This is worker health only: the api's `/readyz` does not require it.
  - `worker.test.ts`'s all-loops-stale test passes `sanctionsIntervalMs: 10`, and its expected stale list becomes `["outbox", "poll", "payouts", "transfers", "kyc", "sanctions"]`.
- **Composition (api and worker):**
  - `PROVIDERS=fake` keeps `createFakeScreening` for both halves, so e2e `block` and `unblock` still work. The worker uses `createFakeSanctionsSource({ db })`.
  - `PROVIDERS=real` uses `joinScreening(createUnconfiguredScreening(), createSanctionsListScreening({ uow, log }))`.
  - The worker uses `createOfacSdnSource({ ...http })`, with the same `HttpOpt` (`opts.fetch`) that every other HTTP adapter in `composeWorker` takes. So the compose test can stub the network for the real source, and production falls back to the global `fetch` (R13). No env key is needed.
- **The guard overrides** are `config:set` on `risk_settings.sanctionsMaxDropPct` and `risk_settings.sanctionsMinAddresses`. They are audited by `config_versions` and need no new ops command (runbook, Task 14).

- [ ] **Step 1: Write failing tests:**
  - **persistence:**
    - `replaceList swaps the whole list in one transaction`: the old addresses are gone, the new ones are present, and the state count is updated
    - `a failed replace leaves the old list`: a duplicate address injected mid-insert rolls everything back
    - `a list state with no addresses is refused by the database`
    - `a 0x address must be stored lowercase`
    - `a 40-hex-digit address without 0x is refused by the database` (R8)
    - `the state's times come from the database clock`: `replaceList` and `markChecked` take no time; `loaded_at` and `checked_at` equal the database's `now()` at the write, and `ageMs` matches `now() - checked_at` (R7)
    - `markChecked never moves checked_at before loaded_at`: with `loaded_at` set in the future by the owner, `markChecked()` leaves `checked_at = loaded_at` and the CHECK holds (R7)
    - `lockForRefresh serialises two transactions`: a second transaction's `lockForRefresh()` waits until the first commits (R7)
    - `the app role can read and replace the list`
    - `the migration adds sanctionsMinAddresses and sanctionsMaxDropPct and keeps owner-set values` (`migration0029.test.ts`)
    - Any test that seeds through `replaceList` for the application tests uses at least 1,000 rows: a shared `sanctionsFixture(n = 1000)` helper, or the fake source's default list.
  - **adapter-ofac** (a stub `fetch`; no live call):
    - `parses Digital Currency Address ids whatever the namespace prefix`: the fixture holds ETH, TRX, SOL and USDT ids under two prefixes
    - `skips ids that are not digital currency addresses`: a passport id in the fixture
    - `reads the publish date`
    - `a HEAD with the same Last-Modified and Digest answers unchanged without a GET`
    - `a HEAD without Last-Modified always downloads`, also when `since.lastModified` is null
    - `the stored version is the HEAD's, not the redirect target's`
    - `a body whose digest differs from the HEAD is not stored with the HEAD version`: entries returned, version `lastModified` and `digest` null
    - `the fixture parsed one character per chunk gives the same entries as one chunk`, and the same with seeded random chunk sizes
    - `a multi-byte name next to an id survives any chunk split`: bytes split inside the character, through the adapter's streaming decoder
    - `every request sends the User-Agent`
    - `a redirect is followed`
    - `a 403 or a 5xx is unknown`
    - `a body cut off mid-element is unknown`
    - `a download past 120 s is unknown`
    - `an aborted signal ends a download at once with unknown`: the stub `fetch` waits on its signal; aborting answers `unknown` within 100 ms (R11)
    - `the source passes sanctionsSourceConformance`
  - **application:**
    - `a changed list is loaded and the pass is clean`
    - `an unchanged list only moves checked_at`
    - `a list of 999 addresses is refused and the old list stays`: returns false, `reporter.capture` is called once, and the rows are unchanged
    - `a drop over sanctionsMaxDropPct is refused`: from 2,000 stored, 1,599 is refused and 1,600 accepted at 20
    - `raising sanctionsMaxDropPct lets a large drop through`: from 2,000 to 1,200 with `sanctionsMaxDropPct` 50
    - `lowering sanctionsMinAddresses lets a smaller list through`: 999 accepted with `sanctionsMinAddresses` 900
    - `a fetch that fails keeps the list and withholds the beat`: `unknown` and a throw both return false
    - `0x addresses are stored lowercase and others as listed`: a checksummed EVM, a Tron and a Solana address
    - `an EVM address listed without 0x is stored with it and blocks` (R8): `normalizeSanctionedAddress("AbC…40 hex")` is `"0xabc…"`, and the address screens `blocked` on base
    - `an address under two symbols is one row with both symbols`
    - `losing the EVM family is refused even when the total passes` (R8): from 2,000 stored with 150 EVM, a list of 1,900 with 0 EVM is refused, and so is one with 119 EVM at `sanctionsMaxDropPct` 20; 120 EVM is accepted
    - `the guards read the state inside the replacing transaction` (R7): two `refreshSanctionsList` passes run at once against a slow fake source; both return true, the rows equal the list once, nothing fails on a duplicate key, and the second pass only marks it checked
    - `the refresh writes no worker time` (R7): a pass with the worker's test clock a year ahead leaves `checked_at` at the database's `now()`
    - `an aborted pass returns false and writes nothing` (R11)
    - `a listed EVM address is blocked whatever its case`
    - `a listed EVM address is blocked on base, ethereum and bsc`
    - `a listed Solana address is blocked only in its exact case`
    - `an address not on the list is clear`
    - `an empty list is unknown`
    - `a list last checked 48 hours and one minute ago is unknown`: the owner sets `checked_at = now() - interval '48 hours 1 minute'` (and `loaded_at` at or before it); no application clock is involved (R7)
    - `a list checked 47 hours ago still answers`
    - `a database error is unknown`
    - `a stale or empty list's refusal promises no retry` (`withdrawAddresses.test.ts`, R6): SCREENING_UNAVAILABLE with "We can't check this right now. Nothing was saved." and no "Try again shortly."; an `unknown` from the unconfigured adapter keeps the Phase 4 copy
    - `the sanctions list adapter passes screenAddressConformance` (seeded list)
    - `joinScreening takes screenPerson from one half and screenAddress from the other`
  - **worker:**
    - `the sanctions loop beats only on a clean pass`
    - `a stale sanctions loop turns worker health red`
    - `stopping during a slow sanctions fetch returns at once` (R11): a stub source whose `fetchList` waits until its signal aborts; once it has been called, `stop()` resolves within 1 s, the stub saw `signal.aborted === true`, and no beat was written
    - `the worker composes the sanctions source for fake and real providers`: for real providers, a stub `opts.fetch` serving the fixture is what the OFAC source calls (R13)
  - **api:**
    - `real providers refuse a withdrawal address while the sanctions list is empty`: SCREENING_UNAVAILABLE
    - `real providers block a listed address and pass an unlisted one once the list is loaded`: ADDRESS_BLOCKED, then a clear screen
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/persistence --filter=@settle/adapter-ofac --filter=@settle/fakes --filter=@settle/application --filter=@settle/worker --filter=@settle/api`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline and `pnpm depcruise`. Expected: pass.
- [ ] **Step 4:** Commit `feat(screening): wallet screening from our own copy of the Treasury sanctions list`.

### Task 8: Account recovery

**Files:**
- Create: `packages/application/src/recovery/attempt.ts`, `packages/application/src/recovery/complete.ts` (+ tests)
- Modify: `packages/application/src/index.ts`, and the Task 6 tests in `packages/application/src/compliance/documentPoll.test.ts` and `tools/ops` whose `it.todo`s this task turns into tests

**Interfaces:** all return `Outcome`, and every failure before identity is `RECOVERY_NO_MATCH`. Every success is `{ step: RecoveryStep }` (Task 1: `"identity" | "contact" | "verify" | "awaiting_review" | "done" | "dead"`), plus `session` on `done` (pre-flight C24).
- `startRecovery(deps): Promise<Outcome<{ token: string }>>`. The attempt starts at the internal step `bank`, which is never returned: the client always shows the bank form after start, and `recoveryBank` answers `{ step: "identity" }`. Requires `recoveryEnabled` **and** a configured `NOT_ME_TOKEN_SECRET` (Task 5), else `RECOVERY_OFF` (pre-flight C2). The 10-per-IP-per-hour limit is only the Task 10 `RATE` rule, so it takes no `ip` (pre-flight C19).
- When `completeRecovery` inserts the `contact_changes` row, it pre-generates the change id and stores `not_me_token_sha256 = sha256(base64url(HMAC-SHA256(NOT_ME_TOKEN_SECRET, changeId)))`, `new_contact_sealed` and `new_contact_bidx` (D13, pre-flight C3).
- `recoveryBank(deps, token, { bankCode, accountNumber })`:
  - Resolve with `BankDirectory`.
  - Look up `bankAccountOwners(bankCode, accountNumber)` (plaintext; the repo uses the blind index). Exactly one owner with a `verified` account is required; anything else silently sets `user_id` null.
  - Always advance to `identity`.
  - An unresolvable bank → `BANK_ACCOUNT_UNRESOLVED`. That is not about Settle, so it may say so.
- `recoveryIdentity(deps, token, { kind, number })`:
  - Read the attempt with `attemptByTokenForUpdate(sha, now)` inside the transaction that writes the try (the row lock stops two concurrent tries both writing `identityTries: 1`).
  - D11 rules and the D6 limits. A resolved user at the daily try cap → `identity_tries + 1` and `RECOVERY_NO_MATCH`, with no lookup (D6 controller ruling).
  - A `kind` other than `nin` or `bvn` → `VALIDATION`, before the attempt's user is read.
  - **BVN try:** no provider call for any user, so the BVN path has no timing or outage difference between users. It passes only when the user holds a verified BVN and `idNumberMatches(userId, "bvn", number)` is `match`. A null user, no stored BVN or `differs` fails the try. It still writes one unpaired `bvn` row (purpose `recovery`, `providerRef` null), so it counts toward the D6 cap like a NIN try.
  - **NIN try:** if `"nin" ∉ kyc.manifest.idKinds` → `VERIFICATION_UNAVAILABLE` (`detail.kind` "nin"), before the user is read, with no try spent and no call. Otherwise spend one `kyc:calls:{userId}` event (when the user is known), then `lookupId` runs **first, on every NIN try**, before any user-dependent branch (pre-flight C8). Then:
    - a user holding a verified NIN passes only on `idNumberMatches` = `match`;
    - a user with **no stored ID** passes on `namesMatch` against the step-1 account;
    - a user holding only a BVN fails the try, because the name path is only for users with no stored ID.
  - Never open the stored number.
  - The daily cap is `ID_LOOKUPS_PER_DAY` (still 3 tries, D6). Every recovery try writes one unpaired row, so recovery stays at 3 a day. The shared in-flight guard bucket is now `LOOKUP_GUARD_MS = 60_000` (Task 7b), and it is taken for BVN and NIN tries alike.
  - **A try refused by the in-flight guard, the try cap or the call budget** (controller ruling, 2026-12-08):
    - Order, after the kind check: the try cap and the call budget (NIN tries only) when the attempt has a user, and the guard for every try, all before any call.
    - The guard bucket is `kyc:lookup:{userId}` when the attempt has a user, else `kyc:lookup:attempt:{attemptId}`, so a quick retry on one attempt behaves the same whether or not the account exists.
    - A refusal is a failed try: `identity_tries + 1` and `RECOVERY_NO_MATCH` (the third failure sets `dead`), with no `identity_checks` row and no call. It answers exactly as a wrong number does (as in the Task 5 carry, never RATE_LIMITED), and every refusal is counted, so retries stay bounded by the attempt's 3 tries.
    - Cost: a person who retries within a minute of a failed try spends a try. The `recover.id` refusal tells everyone "Wait a minute before you try again." (Task 11).
  - `unknown` → `VERIFICATION_UNAVAILABLE`, and no try is spent, whatever the user.
  - A null user, a not-found number, a mismatch or a different number → `identity_tries + 1` and `RECOVERY_NO_MATCH`; the third failure sets `dead`.
  - A pass → step `contact`, and set `identityPassedAt` in the same `advanceAttempt` patch (set once).
- `recoveryDocument(deps, token, { front, back?, selfie })`:
  - Pre-generates the check id and submits with `ref` = that id (D1). Inserts the check (purpose `recovery`) and sets `document_check_id` (one attempt per check: a unique index) and step `contact`.
  - A null user still "succeeds" here: the check is stored with `user_id` null, and the poll (Task 6) rejects it automatically. That keeps the answer uniform (pre-flight C7).
  - A resolved user at the daily document cap gets the same `{ step: "contact" }`, and nothing is submitted or stored (pre-flight C8).
  - `unknown` from `submitDocument` → `VERIFICATION_UNAVAILABLE`, and nothing is stored.
- `recoveryContact(deps, token, { kind, value })`:
  - Normalise the contact.
  - A contact belonging to any user other than the attempt's → `CONTACT_IN_USE`, worded "This email or phone can't be used. Try another."
  - Send a 6-digit code (the sign-in code rules: 10 minutes, 3 tries) and move to step `verify`. Code attempts are counted under `attemptByTokenForUpdate`, as identity tries are.
  - If this uses `IdentityRepo.findUserIdByContact`, remember it holds that user's row `FOR SHARE` (see the locking note below).
  - The response never echoes the contact, masked or not; the web shows what the person typed (pre-flight C18).
- `recoveryVerify(deps, token, { code, userAgent })`:
  - If identity passed (`identityPassedAt` is set), or the document check is already `approved` (`checkById`), `completeRecovery` runs at once and returns `{ step: "done", session }` (pre-flight C6).
  - If a document is still pending, set step `awaiting_review` and return `{ step: "awaiting_review" }`.
- `completeRecovery(deps, attemptId)` is D12, idempotent per attempt. It reads the attempt with `attemptById` (it may run after the cookie's 30 minutes). It advances only with `advanceAttempt(id, ["awaiting_review", "verify"], { step: "done" })`, so a call while the attempt is at `contact` changes nothing (pre-flight C6).
  - **Order inside its one transaction:** take the user-row lock first (`lockCashoutProfile`; `replaceContact` also takes it), **then** read the old-contacts snapshot (`contactsOf`), `insertContactChange` (returns false if the attempt already has a change: stop, already completed), `replaceContact` (returns false if another user now holds the contact: roll back and answer `CONTACT_IN_USE`), `extendMoneyOutLock`, and only then `revokeAllSessions`, so a sign-in in flight is waited for and its session is revoked.
- **Locking note:** `IdentityRepo.findUserIdByContact` holds the found user's row `FOR SHARE` until the transaction ends. A transaction must not later take `FOR UPDATE` on (or update) the same user after it (`lockCashoutProfile`, `replaceContact`), or it can deadlock. Run the contact-in-use check in its own transaction, never in the one that completes the recovery.
- `recoveryCheckup(deps, userId)` sets `recovery_checked_at` (the `settings.recovery` "They're all still mine").

- [ ] **Step 1: Write failing tests:**
  - `a full BVN recovery signs in on a new session with a 24 hour hold`: seeded with a verified BVN; assert zero `lookupId` and `confirmId` calls (R10)
  - `a full NIN recovery signs in on a new session with a 24 hour hold`
  - `a BVN-only tier 2 user recovers with that BVN` (R10): a user whose only stored ID is a BVN passes the identity step with it, with no provider call
  - `a BVN try for a user with no stored BVN fails and makes no call`: no match, `identity_tries + 1`, and one `bvn` row counted; the same answer for a null user
  - `a user holding only a BVN who gives a NIN fails the try` (R10): the lookup runs (C8), the try fails, and no name match is used
  - `a NIN try with no kyc vendor is VERIFICATION_UNAVAILABLE for every user and spends no try`, using `createFakeKyc({ db, idKinds: [] })`, with an unknown and a real bank account
  - `every old session is revoked`
  - `old contacts get contact_changed with a not-me link, and the new contact gets recovery_complete`
  - `an unknown bank account and a wrong BVN give the same answer`
  - `a bank account on two users is no match` (Review Focus 1)
  - `a user with a verified NIN must give the same NIN`
  - `three failed identity tries end the attempt`
  - `an expired attempt is RECOVERY_EXPIRED`
  - `a document recovery waits for approval, then completes from the worker`: this enables Task 6's todos (`kyc:decide approve completes a pending recovery`, `an approved recovery document with no user is rejected and never completes`, `a recovery document approved before the contact step leaves the attempt at contact`)
  - `a document approved before the code is verified completes on verify`
  - `completeRecovery on an attempt at contact changes nothing`
  - `completeRecovery twice makes one contact change` (the second `insertContactChange` is false)
  - `the identity pass is recorded in identity_passed_at, and an approved document check sets it too`
  - `two concurrent identity tries count two` (`attemptByTokenForUpdate`): on a fixed test clock, two wrong tries at once on one attempt with a resolved user. The row lock serialises them, and the second is refused by the in-flight guard, which is a failed try. So `identity_tries` is 2 and one `identity_checks` row is written.
  - `a try refused by the in-flight guard or the call budget fails the try with no row and no call`: `RECOVERY_NO_MATCH`, `identity_tries + 1`, zero `lookupId` calls; the same answer and count for a null user's second try within 60 s on one attempt
  - Every other test that needs a later try to reach the comparison or the provider moves the test clock 61 s first.
  - `an outage answers VERIFICATION_UNAVAILABLE for a null user too`: the fake's `99` number with an unknown bank account and with a real one → the same code, and no try spent
  - `a user at the document cap gets the same answer and nothing is submitted`
  - `recovery is off without a not-me secret`
  - `the contact change stores the new contact sealed and the token's hash`
  - `a contact on another account is CONTACT_IN_USE`
  - `recovery never raises a tier`
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(recovery): bank plus identity, a new contact and a 24-hour hold`.

### Task 9: "It wasn't me" and freezing

**Files:**
- Create: `packages/application/src/recovery/notMe.ts` (+ test)
- Modify: `packages/application/src/index.ts` (exports); `apps/api/src/routes/testing.ts` and `packages/contracts/src/api.ts` (the freeze test route below)

**Interfaces:**
- `notMe(deps, { token }): Promise<Outcome<{ frozen: true }>>` (D13), one transaction. It returns no contact (pre-flight C18).
  - **Order:** find the change with `contactChangeByToken`; take the user-row lock (`lockCashoutProfile`; `restoreContacts` also takes it) **before** reading the old-contacts snapshot or `latestContactChange`; restore the contacts (`restoreContacts`, false means a contact another user now holds was skipped) **before** `revokeAllSessions`; then `markUndone` (false means it was already undone: `NOT_ME_USED` "used"), `setFrozen(userId, now)`, `openCase` (false is fine: one is already open) and enqueue.
  - **Locking note:** `IdentityRepo.findUserIdByContact` holds the found user's row `FOR SHARE` until commit. A transaction must not later take `FOR UPDATE` on (or update) the same user after calling it, or it can deadlock. `notMe` never needs it: it finds the user from the change.
  - It restores contacts **only if** this change is the user's latest (`latestContactChange`) and not undone. A token from an older change freezes, opens the case and marks that change undone, but restores nothing.
  - It enqueues `account_frozen` with the pressed change's id, so the handler sends to that change's `old_contacts_sealed` (pre-flight C4).
  - A second use → `NOT_ME_USED` with `detail.state: "used"`, with nothing changed. An expired or unknown token → `NOT_ME_USED` with `detail.state: "expired"`, with nothing changed (pre-flight C17).
- `notMeStatus(deps, token): Promise<"live" | "used" | "expired">` (for the page's first paint; it changes nothing). An unknown token is `"expired"`.
- **Test route** (fake-only, the rules of Task 2's test routes; pre-flight C14): `POST /v1/_test/users/frozen {username}` freezes only: it calls `AccountRepo.setFrozen(userId, now)` and answers 204. There is no unfreeze route: the app role cannot set `frozen_at` back to NULL (`users_money_out_guard`), and a test route must not get an owner-role path. Tests that freeze use a fresh user made for that test and leave it frozen; nothing unfreezes in `afterEach` or `finally`.

- [ ] **Step 1: Write failing tests:**
  - `not me restores the old contacts, signs out everywhere and freezes`
  - `pressing it twice is NOT_ME_USED` with `detail.state` "used"
  - `an older change's token freezes but restores nothing newer` (Review Focus 2)
  - `an older change's token sends account_frozen to that change's old contacts`
  - `an expired token is NOT_ME_USED with state expired and changes nothing`
  - `an unknown token's status is expired`
  - `account_frozen goes to the restored contacts`
  - `the not-me answer carries no contact`
  - `the freeze test route is absent when PROVIDERS=real`
  - `the frozen account still receives a deposit`
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(recovery): it wasn't me undoes the change and freezes money out`.

### Task 10: API routes

**Files:**
- Create:
  - `apps/api/src/routes/verify.ts`
  - `apps/api/src/routes/limits.ts`
  - `apps/api/src/routes/recovery.ts`
  - `apps/api/src/routes/notMe.ts` (+ tests)
- Modify:
  - `apps/api/src/app.ts`
  - `apps/api/src/routes/public.ts` (+ test)
  - `apps/api/src/routes/me.ts`
  - `apps/api/src/middleware/rateLimit.ts` (new `RATE` rules; the recovery start limit of 10 per IP per hour, which is the only place that limit lives (pre-flight C19), and the per-IP rule `route:kyc:ip:{ip}`, 20 per hour, one bucket shared by `POST /v1/verify/id`, `POST /v1/verify/document`, `POST /v1/recovery/identity` and `POST /v1/recovery/document`, because each can make a paid call (D6))
  - `packages/application/src/profile/profile.ts` (`Me` gains `frozen`, `locked`, `moneyOutLockedUntil` and `paused`; `PublicProfile` gains `identityVerified`), `packages/ports/src/repos.ts` and `packages/persistence/src/repos/accountRepo.ts` (`getPublicProfile` also selects `users.tier`), `packages/contracts/src/api.ts` (`PublicProfileResponse`, the `Me` response (pre-flight C26), `VerifyIdBody`, and `VerificationView.missing: string[]`)
  - `packages/application/src/compliance/` (a `verificationView(deps, userId)` read, using Task 4's `pendingCheckOf` (tier2 and tier3 checks only, never a recovery check) and `openCasesOf`; never `getKyc`)
  - `apps/api/src/types.ts`

**Interfaces:**
- **Signed in:**
  - `POST /v1/verify/id {nin, bvn}`. `VerifyIdBody = z.object({ nin: z.string().max(32), bvn: z.string().max(32).nullable() }).strict()`. The 11-digit and required-BVN checks belong to `verifyTier2`, so its words are used.
  - `POST /v1/verify/document` (multipart, plus an `address` JSON field)
  - `GET /v1/verify` → `VerificationView { tier; pending: { checkId; since } | null; inReview: boolean; idKinds: string[]; missing: string[]; tier3Enabled: boolean }` (`pending` from `pendingCheckOf`, which never shows a recovery check; `inReview` = an open case, from `openCasesOf`, of a kind in `IN_REVIEW_CASES` (Task 7b: `person_screen`, `document_review` and `id_review`))
    - `idKinds` is the fields the form asks for, in order: `["nin", "bvn"]`, or `["nin"]` when `tier2RequiresBvn` is off. It is `[]` when the provider cannot answer one of them: `nin ∉ kyc.manifest.idKinds`, or the BVN is required and `bvn ∉ kyc.manifest.confirmKinds`.
    - `missing` is `missingTier2Ids(kycStatus, tier2RequiresBvn)` for a user at Tier 2 or above, and `[]` at Tier 1.
    - The `verificationView(deps, userId)` deps gain `kyc`.
  - `GET /v1/limits` → `LimitsView`
  - `POST /v1/me/recovery-checkup`
- **Unauthenticated:** the cookie is set on start and cleared on done or dead. `SameSite=Strict`, `Path=${PUBLIC_API_PREFIX}/recovery` (default `/api/v1/recovery`), the path the browser requests through the proxy; set and cleared with the same options.
  - `POST /v1/recovery/start` → `{}` and the cookie (the client shows the bank form next)
  - `/bank`, `/identity`, `/document`, `/contact`, `/verify` → `{ step: RecoveryStep }` (Task 1). On `done`, `/verify` also sets the session cookie; the session token is never in the body (pre-flight C24).
  - No response carries a user id, name or contact, masked or not (pre-flight C18).
  - `GET /v1/not-me/status?t=` → `{ status: "live" | "used" | "expired" }`
  - `POST /v1/not-me {token}` → `{ frozen: true }` only; `NOT_ME_USED` (410) with `detail.state` for a used, expired or unknown token (pre-flight C17, C18)
- **`GET /v1/me`** already returns `tier`; it gains `frozen`, `locked` and `moneyOutLockedUntil` (from `moneyOutStatus`, as the gates decide it: `locked` can be true with a null `moneyOutLockedUntil` when the lock has no valid end time), and **`paused: { sends: boolean; payouts: boolean }`** read from the resolved `feature_flags` (`sendsPaused`, `payoutsPaused`) for the paused banner (founder request, 2026-12-08). Route test: `me reports paused sends and payouts`.
- **`GET /public/:username`** gains `identityVerified` (`tier >= 2`), a boolean only; the tier number is never exposed (D18, pre-flight C22). There is no `public_profiles` view: the profile is built in `profile.ts` from `AccountRepo.getPublicProfile`.
- **`requestLog`** needs no change: it already logs only method, route pattern, status and time (never body, query or raw path). The test below pins that for the new routes.

- [ ] **Step 1: Write failing route tests:**
  - `verify id needs a session`
  - `a recovery response never contains a name or contact`: scan the JSON of every step
  - `the recovery cookie is httpOnly, Strict and path-scoped`
  - `not-me status does not change anything`
  - `public profile shows identityVerified for tier 2`, and the JSON has no `tier` key
  - `verify, recovery and not-me bodies are never logged`
  - `me reports paused sends and payouts` (pre-flight C20)
  - `every recovery step answers only { step }`
  - `the recovery start limit answers RATE_LIMITED on the eleventh start in an hour`
  - `verify shows inReview while a person screen case is open`
  - `not-me answers only { frozen: true }`
  - `verify id takes nin and bvn and answers the Tier 2 result`
  - `verify shows the missing bvn for a tier 2 user with only a NIN`
  - `verify shows inReview while an id_review case is open`
  - `idKinds is empty when real providers have no kyc vendor`
  - `the recovery identity and document routes share the kyc per-IP limit`: 20 calls across `/v1/verify/id` and `/v1/recovery/identity` from one IP in an hour, then the 21st to `/v1/recovery/document` is RATE_LIMITED
  - `me reports locked with no unlock time for a lock with no valid end`
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/api`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(api): verification, limits, recovery and not-me routes`.

### Task 11: Design the missing screens in the prototype

Every screen or state that Tasks 12 and 13 build is drawn first in the design canvas, the "Settle V2 Directions" artifact (https://claude.ai/artifact/6BSwQvbQ5WKJeLesJs9sic). Its `settle-app.html` is identical to `docs/v2/design/settle-app.html`: edit the repo copy, and the controller republishes it to the artifact after review.
- Copy the file's tokens, CSS, helpers and view system.
- Follow every rule in `docs/v2/design/LOCKED.md`.
- Never name the identity vendor.

**Files:**
- Modify: `docs/v2/design/settle-app.html`, `docs/v2/design/settle-comms.html`

**Views to add or change:**
- **`recover.bank`:** remove the "isn't on Settle" refusal (D10). The step always continues.
- **`recover.id`:** add the refusal "We couldn't match these details to a Settle account. Check the bank account and number, or use a photo of your ID." with tries left and "Wait a minute before you try again." (shown to everyone: a try within the minute is refused and counted, Task 8), plus the dead state: "For your safety, this attempt has ended. Start again in a few minutes." It asks for a NIN or a BVN (the person picks which). Under the field: "Use the NIN or BVN you verified with. If you never verified one, use your NIN." The refusal copy "Check the bank account and number, or use a photo of your ID." stays (D11, R10).
- **`recover.photo`:** a real capture step: front, optional back, then selfie, each with retake. Then "Sent for checking."
- **`recover.waiting`** (new): after the contact is verified on the photo route: "We're checking your ID. Most are done within an hour, always within a day. We'll message {masked new contact} when you're back in." The masked contact comes from what the person typed in this flow, never from the API (pre-flight C18).
- **`recover.notme.used`** (new): "This was already handled. Your money is safe."
- **`recover.notme.expired`** (new): "This link has expired. If something looks wrong, contact us." It is shown for an expired or unknown token (pre-flight C17). The support address is `support@settleme.cash` (founder, 2026-12-08); put it in config/copy once, as a mailto link.
- **`settings.verify`:**
  - The form shows a NIN field, then a BVN field. The BVN field is absent when `tier2RequiresBvn` is off. Under the fields: "Your NIN gives us your name and date of birth. Your BVN must belong to the same person."
  - Refusal states, each attached to the field named by `detail.kind`:
    - NIN name mismatch (offers the document route when `tier3Enabled`, else "contact us");
    - "That BVN doesn't belong to the person on that NIN." with "If your BVN and NIN records differ, email support@settleme.cash." (R5);
    - a held number that differs (`detail.reason` "held"): "That isn't the {BVN|NIN} already on your account." (R4);
    - not found (names the number);
    - in use (names the number);
    - couldn't check, on the field named by `detail.kind`, or on the form when there is none (a screen `unknown`);
    - can't check (a step switched off): "We can't check this right now. Your balance is safe.", with no "try again" (R6);
    - too many tries today, with no number in it: "You've used today's tries." (Task 7b);
    - the call budget: "You've reached the most checks we can run for you in a day. Try again in 24 hours." (D6).
  - A BVN that matches only partly shows the in-review state.
  - the in-review state, with the D4 copy; it is also the answer to `VERIFICATION_IN_REVIEW` (a retry while a case is open, pre-flight C9)
  - The state **`settings.verify.missing`**, for a Tier 2 user missing an ID: "Add your {missing}. Your limits stay the same. Nigerian rules ask for both your NIN and your BVN." `{missing}` is built from `GET /v1/verify` `missing` with the country-config names. Draw all three: "Add your BVN." (`["bvn"]`), "Add your NIN." (`["nin"]`) and "Add your NIN and BVN." (`["nin", "bvn"]`). The form still shows every field in `idKinds`, because a held number is typed again (Task 7b step 7).
  - In `settings.recovery`, the row "Add your {missing}" when an ID is missing.
- **`settings.tier3`** (new), in three steps: address, then the document and selfie capture (shared with `recover.photo`), then pending. The done state reuses `settings.verified` with the Tier 3 numbers.
- **The D20 in-flow verify prompt** in `cashout.amount`, `send.amount` and `crypto.amount` as a refusal state: "You can move ${remaining} more today. Verify your NIN and BVN to raise it to ${next} a day." with a quiet "Verify" link. The ID names come from the country config. Draw the two Tier 3 variants too (D20, Task 7b `verifyHint`): "Add an ID document to raise it to ${next} a day." for a Tier 2 user, and "Verify your NIN and BVN, then add an ID document, to raise it to ${next} a day." for a Tier 1 user whose hint skips to Tier 3. A Tier 2 user missing an ID sees only the remaining line, with no verify link. Plus the `TIER_REQUIRED` state on the crypto disclosure, and `settings.verified` with "Back to {flow}". **No** prompt in `signup.*`, `home.*` or `pay.*`.
- **`home.paused`** (founder request, 2026-12-08): a quiet banner when an admin kill switch is on. Sends paused: "Sending is paused right now. Your dollars are safe." Cash-outs paused: "Cash-outs are paused right now. Your dollars are safe." Both: one line covering both. The affected button(s) are disabled with the same line; receiving and the balance are unchanged. Draw it next to `home.frozen` and `home.held` so the three read as one family; if more than one applies, frozen wins, then held, then paused.
- **`home.frozen`** (new Home state): a quiet banner, "Money can't leave your account while we check something. Your balance is safe. We'll email you." Cash out and Send are disabled.
- **`home.held`** already exists (Phase 4: the Home banner at `settle-app.html` line ~2353 and `locked-banner` in `apps/web/app/(app)/home/page.tsx`, fed by `/cashout/options`). Check it still reads right next to `home.frozen`; no new state.
- **The pay page trust list** gains "Identity verified" for Tier 2+.
- **`settle-comms.html`:** emails for `verification_review` (in review, and refused), `recovery_complete`, `account_frozen` and `contact_changed`. Their copy becomes the D17 copy: replace the `// COPY: Task 11` placeholders from Task 1 in the same commit. The `contact_changed` SMS and email both carry the full `settleme.cash/not-me?t={token}` link (pre-flight C5).
  - `identity_verified` for a pair names "NIN and BVN".
  - `limit_reached` reads "Verify your NIN and BVN" when the next tier is 2, and "Add an ID document" when it is 3 (`nextAsk`, Task 7b). Draw the variant with no ask, for a Tier 2 user missing an ID: it says only when the limit resets.
  - Add the Tier 3 refusal line "Add your BVN first, then your ID document."
  - The `verification_review` refusal email has three variants, chosen by `refusedKind` (Task 7b): `"document"` (the photos), `"id"` (a person-screen ID check) and `"id_pair"` (a rejected `id_review` pair): "We couldn't confirm that your BVN belongs to the person on your NIN." This extends the Task 6 carry: the wording depends on the check kind, so neither ID variant talks about photos. Step 3 writes each variant's copy into the `refusedKind` branches of `renderVerificationReview`.

Every new view works in Paper and Dark, fits 400px with no sideways scroll, and has an entry in the screen's sub-nav and the states gallery.

- [ ] **Step 1:** Add the views. Check each one in light and dark, at 400px and at desktop width.
- [ ] **Step 2:** Run `grep -niE "dojah|smile|chainalysis|onswitch|ofac|treasury" docs/v2/design/*.html`. Expected: no hits.
- [ ] **Step 3:** Update the Task 1 template copy, including Task 7b's `refusedKind` and `nextAsk` placeholders (one render test per `refusedKind` variant), and run `pnpm turbo test --filter=@settle/contracts`. Expected: pass.
- [ ] **Step 4 (controller, after review):** Republish the artifact with the changed files.
- [ ] **Step 5:** Commit `design: Phase 5 screens (verification states, Tier 3, photo capture, recovery waiting, frozen and held home)`.

### Task 12: Web: Verify, Tier 3, Limits and Recovery check-up

**Files:**
- Create under `apps/web/app/(app)/settings/`:
  - `verify/page.tsx`, `verify/tier3/page.tsx`, `limits/page.tsx`, `recovery/page.tsx`
  - `apps/web/components/IdCapture.tsx` (shared with Task 13)
  - `apps/web/lib/verify.ts` (+ unit tests)
  - `apps/web/e2e/verify.spec.ts`, `apps/web/e2e/limits.spec.ts`
- Modify:
  - The Settings index, `apps/web/app/(app)/settings/page.tsx` (a client page: a `.nrows` list holding the Privacy `Link.nrow`, then the crypto disclosure for `canWithdraw`): add rows Limits, Verify (or "Verified, Tier N") and Recovery beside Privacy. The row never names a missing ID: D20 asks for it only on Settings › Verify and the recovery check-up. Its `SettingsMe` type gains `tier`.
  - Home (`apps/web/app/(app)/home/page.tsx`), the send and cash-out pages: the held banner already exists but keys on `moneyOutLockedUntil`. Drive the frozen state from `CashoutOptions.frozen` and the held state from `CashoutOptions.locked`, and show the unlock time only when `moneyOutLockedUntil` is non-null (else "Money can't leave your account right now. Your balance is safe."; unit test `a lock with no valid end still shows the held banner`). Add the paused banner from `GET /v1/me` `paused` (precedence frozen > held > paused; e2e `a paused send shows the banner and disables Send`, resetting the flag in `finally`)
  - The pay page's trust list: `apps/web/components/TrustBlock.tsx`, `apps/web/lib/pay.ts` (`trustRows`) and `apps/web/lib/server.ts` (the profile type), for "Identity verified"
  - `apps/web/lib/copy.ts`, and the per-flow error words: `LOCAL_COPY` in `apps/web/lib/api.ts` (cash-out), `sendErrorMessage` in `apps/web/lib/send.ts`, `cryptoErrorMessage` in `apps/web/lib/crypto.ts` (add `ACCOUNT_FROZEN` and the `LIMIT_EXCEEDED` verify line to each)

**Interfaces:**
- Consumes `GET /v1/verify`, `POST /v1/verify/id`, `POST /v1/verify/document`, `GET /v1/limits`, `POST /v1/me/recovery-checkup`, `GET /v1/me` (`tier`, `frozen`, `locked`, `moneyOutLockedUntil`) and `GET /v1/cashout/options` (`frozen`, `locked`, `moneyOutLockedUntil`). The held and frozen states come from `frozen` and `locked`, never from `moneyOutLockedUntil` alone, which is null for a lock with no valid end time.
- **`IdCapture`:**
  - Uses `<input type="file" accept="image/jpeg,image/png" capture>` for the ID and `capture="user"` for the selfie.
  - Downscales on the client to at most 2000px JPEG before upload, staying under 5 MB.
  - Never stores images in local storage.
- The verify form renders one 11-digit field per `idKinds` entry, in order, and posts `{ nin, bvn }`, with `bvn: null` when it is not asked.
- A refusal's `detail.kind` marks the field.
- ID names come from `idKinds` and the country config, never from literals in components. The country config is `ID_NAMES` (`{ nin: "NIN", bvn: "BVN" }`) plus a `joinIdNames(kinds)` helper ("NIN and BVN"), both exported from `apps/web/lib/copy.ts`: the web does not depend on `@settle/application`.
- **`recovery/page.tsx`:** add the row "Add your {missing}", linking to `/settings/verify`, when `missing` is non-empty. It appears only here and on Settings › Verify (`settings.verify.missing`), never in the Settings index or a money flow (D20).
- **Phase 4's `moneyOutFailure(e, phase, words)`** (`apps/web/lib/send.ts`) returns a string and treats any answer with a real server code as a refusal that keeps its own words (so `ACCOUNT_FROZEN`, `MONEY_OUT_LOCKED` and the verify line are refusals, never "unclear"). The inline verify link therefore cannot come from that string: add `verifyPromptOf(e: unknown): { text: string; href: string } | null` in `apps/web/lib/verify.ts`, which reads `ApiError.detail.verifyDailyUsd`, and have the three money-out pages render it beside the error.
- **The D20 in-flow prompt:**
  - Cash-out, Send and the crypto withdraw flow (Phase 3/4 pages) show the inline line "Verify your {ids} to raise it to ${nextDailyUsd} a day" whenever a refusal carries `detail.verifyDailyUsd`. `{ids}` is built from `detail.verifyIds` with the country-config names (`joinIdNames`): "NIN and BVN", or "NIN". The ID names come from the country config in `copy.ts`, never a literal in a component. When `detail.verifyTier` is "3", the line is "Verify your {ids}, then add an ID document, to raise it to ${nextDailyUsd} a day" with `verifyIds`, or "Add an ID document to raise it to ${nextDailyUsd} a day" without (Task 11). On `LIMIT_EXCEEDED` the line is preceded by "You can move ${remaining} more today." from the existing `detail.remainingUsd`.
  - It links to `/settings/verify?return=/cash-out` (or `/send`, or `/settings/crypto`).
  - After verifying, `settings.verified` has a "Back to {flow}" button that returns there. The `return` value is validated against an allowlist of the three paths: `/cash-out`, `/send` and `/settings/crypto` (the withdraw flow lives on the crypto settings page).
  - Sign-up, Home and every receive or pay page never render a verify prompt.

- [ ] **Step 1: Write failing tests:**
  - **unit:** `limits copy shows used of daily and the reset time`; `verify maps each error code to the Task 11 copy` (with the `detail.kind` "nin" and "bvn" variants, the `detail.reason` "held" variant, the switched-off copy and the call-budget copy); `the return path accepts only the three flows`; `the verify form posts nin and bvn from idKinds`; `the verify prompt words a Tier 3 hint with and without verifyIds`; `the missing-ID line names each missing ID` ("BVN", "NIN", "NIN and BVN")
  - **e2e:**
    - `a new user signs up, receives, cashes out and sends without ever being asked for ID` (Review Focus 0): asserts no element with the verify prompt text appears and the URL never matches `/settings/verify`
    - `a tier 1 cash-out over the limit offers verify, and verifying returns to cash out`
    - `a tier 1 user verifies a NIN and BVN and sees $2,000 a day`: both identities are set via the test route, with the same name and dob
    - `a BVN that belongs to someone else shows the BVN mismatch state`: the test route sets the BVN identity with different first and last names **and** a different `dob`; with the default dob it would be a partial match and show review
    - `a BVN that only partly matches shows the review state`
    - `a flagged surname shows the review state`
    - `limits page shows used and remaining`
    - `a frozen user sees the banner and cannot open cash out`: a fresh user made for this test, frozen with `POST /v1/_test/users/frozen` (Task 9) and left frozen (there is no unfreeze route; the app role cannot clear `frozen_at`)
    - `a verify retry while in review shows the review state`
    - `a tier 2 user with no ID on file keeps tier 2 and is asked for the missing IDs on the check-up`: use `POST /v1/_test/users/tier`; the check-up and Settings › Verify read "Add your NIN and BVN.", and the Settings index and the cash-out page show no ID prompt
- [ ] **Step 2:** Run `pnpm --filter @settle/web test` and `pnpm --filter @settle/web e2e`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run both again, then the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(web): verification, Tier 3, limits and recovery check-up`.

### Task 13: Web: Recovery flow and "It wasn't me"

**Files:**
- Create:
  - `apps/web/app/recover/page.tsx`: one client flow, steps driven by `{ step }`
  - `apps/web/app/not-me/page.tsx`
  - `apps/web/lib/recovery.ts` (+ unit tests)
  - `apps/web/e2e/recovery.spec.ts`
- Modify: `apps/web/app/signin/page.tsx` ("Lost your phone or email?" and "Can't get your code?" link to `/recover`)

**Interfaces:**
- The `/recover` steps mirror `recover.start` → `bank` → `id` or `photo` → `contact` → `held` or `waiting`. They are driven by the API's `{ step: RecoveryStep }` (Task 1, pre-flight C24):
  - after start → the bank form
  - `identity` → `recover.id` or `recover.photo`
  - `contact` → the contact form
  - `verify` → the code form
  - `done` → `held`
  - `awaiting_review` → `waiting`
  - `dead` → the dead state
- The `held` view shows the unlock time from `GET /v1/me` after the new session is set. It keys on `locked` and shows the time only when `moneyOutLockedUntil` is non-null (Task 12).
- The `waiting` view masks the contact the person typed in this flow; no response carries it (pre-flight C18).
- `/not-me?t=` calls `GET /v1/not-me/status` first. A live token shows one button, "Stop it", which calls `POST /v1/not-me`. Then it shows `recover.notme`; `used` shows the used view, and `expired` (also an unknown token) the expired view. A `NOT_ME_USED` answer to the press shows the view named by `detail.state` (pre-flight C17).
- The flow lives on the main app origin, so the API cookie path rules hold.
- The recovery code step cannot reuse the `StepUpCode` component (`apps/web/components/StepUpCode.tsx`): it is bound to a signed-in `StepUpPurpose` and subject and calls `requestStepUpCode`. Copy its look (heading, 6-digit field, "Send a new code") and the field behaviour of `apps/web/app/signin/page.tsx` instead.
- The `recover.id` step offers a NIN or a BVN, with names from the country config (`ID_NAMES` in `apps/web/lib/copy.ts`, Task 12) (R10).

- [ ] **Step 1: Write failing e2e tests:**
  - `a user recovers with bank and BVN, lands on the held screen and cannot cash out`: its user is seeded with a verified BVN (R10)
  - `a user with no stored ID recovers with bank and NIN, lands on the held screen and cannot cash out`
  - `a wrong BVN three times ends the attempt`: no wait between tries is needed. A try within the minute is refused by the in-flight guard, which also counts as a failed try (Task 8), so the attempt ends after three either way.
  - `photo recovery waits, then the user can sign in with the new email after kyc:decide approve`: the check id comes from the fake (`providerRef` = `"doc_" + checkId`); approve with `POST /v1/_test/kyc/decide` (Task 6, pre-flight C14)
  - `the old email's not-me link freezes the account and signs out the new session`
  - `opening the not-me link twice shows already handled`
  - `an expired not-me link shows the expired view`
- [ ] **Step 2:** Run `pnpm --filter @settle/web e2e`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run it again, then the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(web): account recovery and it wasn't me`.

### Task 14: Composition, ADR, runbook and roadmap

**Files:**
- Modify: `docs/superpowers/plans/2026-11-16-settle-v2-roadmap.md`, plus the composition test file in `apps/api` (the compose files were wired in Tasks 2 and 6, and Task 7c added the sanctions list screening and the sanctions source)
- Create:
  - `docs/adr/0013-identity-checks-and-recovery.md` (0012 is `0012-outgoing-transfers.md`)
  - `docs/runbooks/compliance.md` (it must include: a KYC vendor outage turns worker `/healthz` red after about 3 minutes, by design, matching Phase 4's poll contract; what to check and that no money is affected — controller ruling, 2026-12-08)

**Interfaces:**
- **Wiring is already done** (pre-flight C1): Task 2 wired the api (`PROVIDERS=fake` → `createFakeKyc` and the fake screening; `PROVIDERS=real` → `createUnconfiguredKyc` and `createUnconfiguredScreening`), and Task 6 wired the worker and registered `kycPoll`. Task 7c joined `screenAddress` from the sanctions list in real mode and registered the `sanctions` loop. This task only checks it:
  - the composition test below
  - the worker's `kyc` health limit is `3 * kycPollIntervalMs + handlerMs` (about 3 minutes). Like `payouts` and `transfers`, it is worker health only (`/healthz`); the api's `/readyz` does not require it.
  - the worker's `sanctions` health limit is `3 * sanctionsIntervalMs + 180 000` (about 3 h), worker health only
  - Task 15 swaps in Dojah for `KycProvider` and `screenPerson` when its env keys are present, and keeps unconfigured when they are absent. `screenAddress` is always the sanctions list in real mode (Task 7c).
- **The ADR** records:
  - D1–D5: the port split, our name match, one ID per account, storing no returned PII
  - D10–D13: silent account resolution, the hold, the not-me token's lifetime
  - fail-closed `unknown`
  - D18 as a spec amendment: `identityVerified` (a boolean, never the tier) joins spec §9's `public_profile` fields (pre-flight C22)
  - `ops_audit` is append-only by trigger, because the ops tool runs as the owner (pre-flight C11)
  - Tier 2 = NIN lookup plus BVN confirmation (`confirmId`, `confirmVerdict`, `bvnMinConfidence` 90; a partial match goes to review, never to a refusal); the `tier2RequiresBvn` switch; nobody is lowered; the `pair_check_id` link.
  - The D6 rework: 3 tries a day counted by unpaired rows, the `kyc:calls` budget of 10 per 24 h for calls that end `unknown`, and the 60 s in-flight guard.
  - The rest of the D6 rework: a held number that differs is checked after the guard and the cap and counted (R4), and the call budget has its own copy.
  - A final BVN answer (`no_match` or not found) skips person screening, stays counted and opens no case. The `no_match` copy points to support instead (R1, R5).
  - A Tier 3 document approved while a required ID is missing is recorded, and the tier waits for the ID (`tier2IdsComplete`, `hasApprovedTier3Document`; R3).
  - Recovery accepts either ID the user holds, by blind index with no call. The NIN lookup and name path is only for users with no stored ID (R10). A recovery try refused by the in-flight guard, the try cap or the call budget is a counted failed try with the no-match answer (Task 8).
  - Validate BVN: only an answered 4xx with a JSON body (not 401, 402, 403, 408, 424 or 429) is NOT_FOUND and counted; everything else is `unknown` (Task 15).
  - `ops id:release` frees the whole pair by default (R9).
  - Address screening over our own SDN copy: why not the vendor, why XML and not CSV, fail closed when empty or older than 48 h, and the guards: the floor (`sanctionsMinAddresses`, 1,000, counted as unique normalised addresses, not raw entries; today's file is 1,082 entries and 1,065 unique), the drop guard, and the same guards on the EVM family (R8).
  - Freshness is on the database clock only, and the refresh holds a transaction-level advisory lock (R7).
  - 40-hex EVM addresses are normalised with or without `0x` (R8).
  - **Known limit (R8):** OFAC lists Solana owner wallets. A Solana associated token account derived from a listed owner is a different address and would screen `clear`. This cannot happen today, because withdrawals screen Base addresses only. Any future Solana withdrawal must resolve a token account to its owner before screening.
- **The runbook** covers:
  - reading and closing cases
  - `kyc:decide`
  - unfreezing after a `not_me` with `ops unfreeze` (call the old contact first; never unfreeze on an inbound request alone). Only the ops CLI, connecting as the owner, can clear `frozen_at` or shorten a money-out lock; the app role cannot
  - what to do when the vendor is down: nothing; users retry
  - where the vendor holds images, and how to request their deletion
  - **The sanctions list.**
    - A stale `sanctions` loop on `/healthz` (red after about 3 h) means the hourly refresh has failed. Read `SELECT address_count, evm_count, publish_date, loaded_at, checked_at, now() - checked_at AS age FROM sanctions_list_state;`.
    - 48 h after `checked_at`, by the database clock, every withdrawal answers SCREENING_UNAVAILABLE by design. No money moves, and receiving is unaffected.
    - The alert "sanctions list refused" means the new file was under `sanctionsMinAddresses` unique addresses, or dropped more than `sanctionsMaxDropPct` in total or in the EVM family, or lost every EVM address. Check OFAC's recent actions.
    - If it is a real delisting, `config:set` `risk_settings.sanctionsMaxDropPct` high enough, wait for the next hourly pass, then set it back to 20.
    - If a real delisting takes the list under 1,000, `config:set` `risk_settings.sanctionsMinAddresses` just below the new count, wait for the next pass, and leave it there. No release is needed.
  - **`id_review` cases:** decide them with `kyc:decide <NIN or BVN check id> approve|reject --note`, never `case:close`. It prints the BVN verdict and every open case of the pair; one decision settles both cases.
  - **The BVN requirement:** flipping `feature_flags.tier2RequiresBvn` with `config:set` lowers no one. A Tier 3 document approved while the BVN is missing leaves the user at Tier 2 until they add it.
  - **`ops id:release`** (`pnpm ops:id:release <username> [--kind bvn|nin] --note <text> --yes`) frees both of the user's IDs by default; use `--kind` only when the dispute is about one number. `ops unfreeze` also needs `--yes`.
- **Roadmap:** mark Phase 5 done, and note that Phase 4 crypto withdrawals are unblocked in production by the sanctions list (Task 7c), not by a vendor key; also note D20 (no ID up to Tier 1) as a standing product rule.

- [ ] **Step 1:** Write a failing composition test: `real providers without a kyc vendor answer VERIFICATION_UNAVAILABLE and never raise a tier`. Add no new composition test for the sanctions list. Task 7c's two api tests (`real providers refuse a withdrawal address while the sanctions list is empty` and `real providers block a listed address and pass an unlisted one once the list is loaded`) already pin it. This task's check lists them by name (R13).
- [ ] **Step 2:** Implement and write the docs. Run the full pipeline plus `pnpm --filter @settle/web e2e`. Expected: pass.
- [ ] **Step 3:** Commit `chore(p5): composition, ADR and compliance runbook`.

### Task 15: The Dojah adapter (the live check waits for the founder's keys)

**Gate:**
- Steps 1–3 need no account. Build from Dojah's public API documentation. The fixtures are hand-built from the documented shapes and marked "from docs, verify on staging".
- Step 4 needs the founder to have opened the Dojah account and put `KYC_API_KEY` and `KYC_APP_ID` on the server. Claude never asks for or prints them.
- No address-screening adapter is built here: Task 7c replaced it with our own sanctions list (D19).

**Files:**
- Create:
  - `packages/adapter-dojah/` implementing `KycProvider` (including `confirmId`) and `screenPerson`
  - each with contract tests over recorded, PII-scrubbed fixtures marked "from docs, verify on staging"
- Modify: both `compose.ts` files, `packages/config/src/env.ts` (env keys `KYC_API_KEY`, `KYC_APP_ID`), and `tools/providerNames.test.ts`

**Interfaces:**
- Dojah passes `kycConformance` (with the `setConfirmTimeout` control) and `screenPersonConformance` (Task 2's per-operation suites, pre-flight C16).
- **Composition:** `screenPerson` and `KycProvider` come from Dojah when `KYC_API_KEY` and `KYC_APP_ID` are present, else unconfigured (`unknown`, fail closed). `screenAddress` stays the sanctions list (Task 7c's `joinScreening`).
- **Manifest:** `{ provider: "dojah", idKinds: ["nin"], confirmKinds: ["bvn"], documents: true }`.
- **`lookupId`:**
  - `nin` calls `GET /api/v1/kyc/nin?nin=`. The record's date of birth is normalised to `yyyy-mm-dd` (from `YYYY-MM-DD`, `DD-MM-YYYY` or `DD-Mon-YYYY`), or null if it parses as none of them.
  - `bvn` makes no call and answers `unknown`, because the full lookup (`/kyc/bvn/full`) is not sold to new API customers, and `/kyc/bvn/full` is never called.
- **`confirmId`** calls `GET /api/v1/kyc/bvn?bvn=&first_name=&last_name=&dob=` (Validate BVN; `dob` as `yyyy-mm-dd`, omitted when null):
  - `entity.first_name` and `entity.last_name` `{ status, confidence_value }` map to `FieldMatch`;
  - the date-of-birth object maps to `dob`, or `null` if absent;
  - **every answered 4xx with a JSON body, except 401, 402, 403, 408, 424 and 429** → `rejected("NOT_FOUND")`, whatever the JSON says: `{"error": "BVN not found"}`, the archived `{"error": "Invalid BVN supplied"}`, a name or dob format error. So every answered guess is a counted try (D6);
  - 401, 402, 403 and 429 (our account or rate), 408 (the request took too long) and 424 (the upstream source was unavailable), any 4xx whose body is not JSON (a wrong path answers 404 with an HTML page), any 5xx, a timeout or a network error → `unknown`. None of these says anything about the number, so none may spend a user's try;
  - a 200 with no `status` boolean, or any other 200 shape → `unknown` (still bounded by the `kyc:calls` budget).
- **Status mapping** (for `lookupId`, `submitDocument`, `documentResult` and `screenPerson`; `confirmId` follows its own rules above, which override these):
  - only an explicit "no record" is `rejected("NOT_FOUND")`
  - timeouts, 5xx and unknown statuses are `unknown`
  - a sanctions hit is `blocked`, and any "possible match" is `review`
- Names are parsed into `PersonName`. A provider that returns only a full name is split as last token = last name and first token = first name; the rest is middle.

- [ ] **Step 1:** Write failing contract tests against the fixtures, including `a timeout is unknown` and `a possible match is review`, plus `a bvn lookup makes no call and is unknown`, `validate bvn maps per-field status and confidence`, `a BVN not found is NOT_FOUND`, `a BVN confirmation that answers an unrecognised 400 counts` (`{"error": "Invalid BVN supplied"}` → NOT_FOUND), `a 401, 402, 403, 408, 424 or 429 is unknown`, `a 404 with an HTML body is unknown`, `a validate answer with no status is unknown`, `a NIN record's dob is normalised to yyyy-mm-dd or null`, and the composition test `with the kyc keys, screenAddress still comes from the sanctions list`.
- [ ] **Step 2:** Implement and wire. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(adapters): Dojah identity, BVN confirmation and person screening`.
- [ ] **Step 4 (founder, on staging):** one real Tier 2 check with the founder's own NIN and BVN (note the `confidence_value`s it returns, to confirm `bvnMinConfidence`). **Confirm that Validate BVN returns a date-of-birth status when `dob` is sent.** If it does not, `dob` is always null, every try is `partial` and Tier 2 is 100% manual review: stop and ask the controller to re-rule before launch. Confirm the staging worker's `sanctions` loop is green with `address_count` ≥ 1,000, and that one address from the stored list screens blocked. Then flip `tier3Enabled` only after a real document check passes.

---

## Re-checked 2026-12-08 against p4-people 7dc3445

All ten items were checked against the code on this branch, and the plan was corrected in place:
1. **Migrations:** highest is `0025`; this plan uses `0026_config_compliance.sql` and `0027_compliance.sql`. `0020` only touches `risk_settings` and `feature_flags`; `limit_tiers` needs `jsonb_set` per tier. `inDailyUsd` is required, so about 25 fixtures change.
2. **ADRs:** `0012` is taken (outgoing transfers); this plan's ADR is `0013`.
3. **Settings index:** `apps/web/app/(app)/settings/page.tsx` (client page, `.nrows` list); rows go beside Privacy. The withdraw flow is `/settings/crypto`, so the return allowlist is `/cash-out`, `/send`, `/settings/crypto`.
4. **`StepUpCode`:** `apps/web/components/StepUpCode.tsx`, bound to signed-in step-up, so recovery copies its look only.
5. **Test routes:** `apps/api/src/routes/testing.ts`, bodies in `contracts/src/api.ts`, handles on `Fakes` in `apps/api/src/types.ts`; fakes need undo hooks (`09ce243`).
6. **Lock checks:** `moneyOutLockedUntil` is read in `payouts/quote.ts` (missing from the plan), `payouts/confirm.ts`, `payouts/options.ts`, `transfers/quote.ts` (`priceAndStore`, which also serves withdrawals) and `transfers/confirm.ts`. `quoteWithdraw.ts` has none.
7. **`GET /v1/me`:** already has `tier`; gains `frozen` and `moneyOutLockedUntil`. Home reads the lock from `/cashout/options`, which gains `frozen`; `home.held` already exists.
8. **`notifySecurity`:** single-template (`withdraw_address_added`) and reads current contacts, so it is generalised, and recipients come from the contact change's sealed snapshot. Non-security mail gets `notify.compliance`.
9. **`requestLog`:** already never logs bodies or queries; no change, a test only.
10. **Public profile:** no view; built in `profile.ts` from `AccountRepo.getPublicProfile`, which also selects `tier`.

Phase 4 final fixes that touch this plan:
- **Rate limits:** the per-user daily caps count `identity_checks` since `lagosDayStart` (the 3-per-pair pattern), so `unknown` spends no try (from Task 7b its calls still spend the `kyc:calls` budget); per-IP limits use `RATE` rules in `rateLimit.ts`.
- **Error detail:** `detail` is `Record<string, string>`, so the D20 hint is `verifyTier` and `verifyDailyUsd`.
- **Web refusals:** `moneyOutFailure` returns a string, so the verify link comes from `verifyPromptOf(e)`.
- **Alerts and polls:** compliance cases always alert (as `needs_review` does), and `kycPoll` follows the `ok=false` heartbeat contract (an `unknown` result withholds the beat).
- **Not affected:** `NOTE_MAX_CHARS=80` and the excess-fee flag (this phase posts nothing to the ledger and carries no notes).
- **Audit log:** none exists, so Task 4 adds `ops_audit`. `settle_app` has no `DELETE` on `contacts`; Task 4 grants it.
