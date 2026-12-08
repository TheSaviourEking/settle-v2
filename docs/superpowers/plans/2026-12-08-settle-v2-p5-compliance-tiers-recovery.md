# Settle V2 Phase 5: Compliance, Tiers and Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Where this file lives.** `docs/superpowers/plans/2026-12-08-settle-v2-p5-compliance-tiers-recovery.md`, on branch `p5-compliance`, cut from `p4-people` at `7dc3445` (Phase 4 complete). It was re-checked against that code on 2026-12-08; see the note at the end.

**Goal:** A signed-in user can:
- raise their limits to Tier 2 with a BVN or NIN that matches their bank name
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
- **New module:** `packages/application/src/compliance/`, which holds tier verification, compliance cases and the limits read model.
- **New module:** `packages/application/src/recovery/`, which holds recovery attempts, contact changes, "It wasn't me" and freezing.
- **Every port gets a fake and an "unconfigured" adapter that answers `unknown`.** The real vendor adapter is built in this phase, as the last task (Task 15). Until its keys are on the server, `PROVIDERS=real` raises no tier, and recovery offers only the photo route, which waits for a person.

**Founder decisions (2026-12-08):**
- **KYC vendor: Dojah** (decided, overriding spec §16's "to choose").
  - Why: one Nigerian account covers BVN lookup, NIN lookup, ID document plus selfie, and AML/PEP person screening, with pay-as-you-go pricing.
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
| D1 | **`KycProvider`** (in `packages/ports/src/providers.ts`):<br>• `lookupId({ kind: "bvn" \| "nin", number }) → Outcome<{ name: PersonName; dob: string \| null }>`<br>• `submitDocument({ ref, front, back?, selfie }) → Outcome<{ providerRef }>`<br>• `documentResult(providerRef) → Outcome<{ status: "pending" \| "approved" \| "rejected" \| "review"; name: PersonName \| null }>`<br><br>`PersonName = { first: string; middle: string \| null; last: string }`. `rejected("NOT_FOUND")` means the number does not exist. A document check is asynchronous: the worker polls it. | Spec §5.2 names `verifyBvn`/`verifyNin`/`verifyDocument`. Those are the same operations, split so that the provider only returns facts and **the name match is ours** (domain, testable, vendor-independent). | Renaming is mechanical. |
| D2 | **`ScreeningProvider.screenPerson({ name: PersonName; dob: string \| null; country: "NG" }) → Outcome<{ result: "clear" \| "review" \| "blocked" }>`**, added next to Phase 4's `screenAddress`. The unconfigured adapter answers `unknown`. The fake reads a list from the fake store. | Spec §5.2. Extend the existing port; don't duplicate it. | — |
| D3 | **Name match is a domain rule.** `namesMatch(id: PersonName, bankName: string) → "match" \| "mismatch"`:<br>• Normalise: case, diacritics and punctuation removed; tokens split on spaces and hyphens.<br>• It is a **match** when the ID's first and last names both appear among the bank name's tokens, in any order.<br>• Anything else, including a bank name of one token, is a **mismatch**. | Nigerian bank names are often "SURNAME FIRST MIDDLE". Order-free token matching handles that without fuzzy scoring we can't explain. | A mismatch sends people to the document route, which ends with a person. |
| D4 | **Tier rules.**<br>• Tier 2 = a matched BVN or NIN, **and** person screening `clear`.<br>• Tier 3 = Tier 2, **and** an approved document whose name matches the bank name, **and** an address on file.<br>• Screening `review` or `blocked` never raises the tier. It opens a `compliance_case` and shows "We need a little longer to check. We'll email you within a day."<br>• `unknown` from any provider raises nothing, records nothing, and says "We couldn't check right now. Try again in a few minutes." | Vision tiers. Every outside check fails closed (as Phase 4 D10). | — |
| D5 | **One ID, one account.**<br>• `verified_ids(kind, number_bidx)` is the primary key, with `user_id`.<br>• A BVN or NIN already verified for another user is refused with `ID_IN_USE`: "This number is already verified on another Settle account."<br>• Numbers are stored sealed with a blind index (ADR 0009), never in logs. The provider's returned name and date of birth are **not stored**: they are used for the match and the screen, then dropped. We store that it matched, and the number. | Design `settings.verify`: "What we keep: the number, encrypted, and that it matched." It also stops one identity from lifting many accounts. | A real shared-ID case (rare) goes to support. |
| D6 | **Lookups cost money, so they are rate-limited**: 3 ID lookups per user per Lagos day across Tier 2 and recovery, and 20 per IP per hour. Document submissions are limited to 3 per user per day. Beyond that the answer is `RATE_LIMITED`, **except inside recovery**: a recovery attempt whose resolved user has hit the daily cap answers `RECOVERY_NO_MATCH` and runs no lookup, exactly like a non-match, so the cap never reveals that an account exists (controller ruling, 2026-12-08). The per-IP limit still answers `RATE_LIMITED` (it reveals nothing about the account).<br><br>**Mechanism:** the per-user daily counts are row counts of `identity_checks` since `lagosDayStart(now)` (the pattern of the requests cap, `countRequestsTo` in `links.ts`). An `unknown` answer writes no row, so it spends nothing by construction. The per-IP limits use `consumeRate` buckets (`route:kyc:ip:{ip}`), as `limitByIp` does. | Cost and enumeration. | Config later if needed. |
| D7 | **Tier 3 address** is declared, not proven:<br>• `{ line1, line2?, city, state, country: "NG" }`, stored sealed as one JSON value (`users_kyc.address_sealed`).<br>• No proof-of-address document at launch (founder decision, 2026-12-08). | Vision says "ID document and address". Proof-of-address checks are a vendor and ops burden with no launch requirement behind them. | Add a document kind later. Tier 3 users would be asked once. |
| D8 | **Limits across directions.**<br>• **Money out** (cash-out, send and withdraw together) keeps the Phase 3/4 rules unchanged: per transaction and per Lagos day.<br>• **Money in is never refused** (design: "Getting paid is never paused by a limit"). Each tier gains `inDailyUsd`, a **review threshold**. When a user's received total for the Lagos day first exceeds it, a `compliance_case` of kind `receive_over_threshold` opens, once per user per day. Nothing else happens.<br>• Seeded in a new `limit_tiers` version: `inDailyUsd` T1 `"1000.00"`, T2 `"10000.00"`, T3 `"50000.00"` (founder approved, 2026-12-08). The existing out values are copied unchanged. | Spec §10 says "per direction". On-chain receipts cannot be refused, so the in direction is a monitor, not a gate. | Values are config. |
| D9 | **Frozen accounts.**<br>• `users.frozen_at timestamptz NULL`.<br>• `CashoutProfile` gains `frozenAt`.<br>• A new domain function, `moneyOutBlock(profile, now) → null \| { code: "ACCOUNT_FROZEN" } \| { code: "MONEY_OUT_LOCKED"; unlockAt }`, **replaces** the inline lock checks in `payouts/confirm.ts` and `transfers/confirm.ts`, and in both quote/options reads. Frozen wins.<br>• Receiving, signing in and reading still work.<br>• Only the ops CLI `pnpm ops:unfreeze` clears a freeze until the Phase 6 console. | Design `recover.notme`: "Nothing can leave." One shared check means the next money-out flow can't forget it. | — |
| D10 | **Recovery attempt** (`recovery_attempts`):<br>• Started by an unauthenticated person. Held in an httpOnly cookie `settle_recovery` holding an opaque token (stored as sha256). It lasts 30 minutes.<br>• Steps:<br>&nbsp;&nbsp;1. **bank**: bank code and account number. The bank is re-resolved with `BankDirectory` and the name kept.<br>&nbsp;&nbsp;2. **identity**: BVN/NIN, **or** a document.<br>&nbsp;&nbsp;3. **contact**: a new contact plus a code sent to it.<br>• **The bank step never says whether the account is on Settle.** The attempt resolves the user silently. Every failure up to the identity step answers the same: "We couldn't match these details to a Settle account." (`RECOVERY_NO_MATCH`).<br>• Bank accounts shared by more than one user count as no match.<br>• An attempt allows 3 identity tries, then dies. | Spec §9. Revealing at step 1 would let anyone holding an account number learn that its owner uses Settle. **The prototype's step-1 refusal moves to step 2** (Task 11). | Someone who mistypes the account number learns it one step later. |
| D11 | **Identity in recovery.**<br>• If the user already has a verified ID of that kind, the number's blind index **must equal** it.<br>• Otherwise the looked-up name must `namesMatch` the bank name of the account given in step 1. That account must be `verified` and belong to the user.<br>• Recovery never raises a tier. A document route leaves the attempt `awaiting_review` until the document result is approved; then the worker completes it. | Spec §9: "Re-verify the bank account plus an identity check." | — |
| D12 | **Completing recovery** is one transaction:<br>1. Insert a `contact_changes` row (old contacts as a snapshot, the new contact, `not_me_token_sha256`, `hold_until`).<br>2. Replace the user's contact of that kind; the other kind is untouched.<br>3. Set `money_out_locked_until = max(existing, now + recoveryHoldSeconds)`.<br>4. Revoke **every** session.<br>5. Enqueue `contact_changed` to each **old** contact, and `recovery_complete` to the new one.<br><br>Then:<br>• Immediate route: the person is signed in on a fresh session.<br>• Document route: they get the `recovery_complete` message and sign in themselves. | Spec §9 and the `recover.held` design. | — |
| D13 | **"It wasn't me."**<br>• The link is `https://settleme.cash/not-me?t={token}`. **The token is derived, not stored:** `token = base64url(HMAC-SHA256(NOT_ME_TOKEN_SECRET, contact_change_id))` (a 32-byte server secret in env, never logged). The outbox payload carries only the contact change id, as every payload does; the mail handler derives the token when it sends. The row stores `not_me_token_sha256` for lookup (controller ruling, 2026-12-08: keeps tokens out of the outbox table). It is valid for `notMeTokenTtlSeconds` (default 30 days), single-use and idempotent.<br>• `POST /v1/not-me {token}` does all of this in one transaction:<br>&nbsp;&nbsp;– restore the snapshot contacts and remove the new one<br>&nbsp;&nbsp;– revoke every session<br>&nbsp;&nbsp;– set `frozen_at`<br>&nbsp;&nbsp;– open a `compliance_case` of kind `not_me`<br>&nbsp;&nbsp;– enqueue `account_frozen` to the restored contacts<br>• A used or expired token shows the "already handled" state. | Design `recover.notme`. 30 days because the old owner may only notice weeks later. Freezing is still useful after the hold has ended. | A stale link freezes an account that the real owner has to unfreeze through support. |
| D14 | **Compliance cases** (`compliance_cases`):<br>• id, user_id, kind (`person_screen` \| `document_review` \| `receive_over_threshold` \| `not_me`), status (`open` \| `closed`), opened_at, closed_at, closed_by, note, and `subject_id` (the identity check or contact change).<br>• Phase 6 shows them in admin. Until then, `pnpm ops:cases` lists them, and `pnpm ops:case:close <id> --note` closes one.<br>• `pnpm ops:kyc:decide <checkId> approve\|reject --note` settles a `document_review`.<br>• There is **no audit table yet** (only `config_versions` carries an actor and a reason). Task 4 adds an insert-only `ops_audit` table. Every ops command writes one row with actor `ops-cli:{OS user}`, the action, the subject id (a case, check or user id) and the note. | Spec §9: an audit log of every admin action. Case opens also alert (Task 4), as Phase 4's `needs_review` does. | Phase 6 replaces the CLI with console screens. |
| D15 | **Config, seeded in one migration as new versions** that copy the latest and add keys (the Phase 4 D3 pattern):<br>• `risk_settings`: `recoveryHoldSeconds: 86400`, `recoveryAttemptSeconds: 1800`, `notMeTokenTtlSeconds: 2592000`. (`seconds` is capped at 86 400, so this field gets its own bound of 3 600 to 7 776 000.)<br>• `feature_flags`: `tier2Enabled: true`, `tier3Enabled: false`, `recoveryEnabled: true`.<br>• `limit_tiers`: `inDailyUsd` per tier (D8).<br><br>`tier3Enabled` stays off until a document vendor is wired. | Admin-controlled config (vision). | `config:set`. |
| D16 | **Uploads.**<br>• `POST` multipart, fields `front`, `back` (optional) and `selfie`. JPEG or PNG only, checked by magic bytes, at most 5 MB each.<br>• They are passed straight to `KycProvider.submitDocument` as `Uint8Array`, and **never written to the database, disk or logs**.<br>• The request log already never records bodies or query strings (it logs method, route pattern, status and time only), so these routes need no change; Task 10 pins it with a test. | PII minimisation, spec §9. The vendor holds the images. | — |
| D17 | **Notifications** (templates in `contracts/notifications.ts`; Security templates go by email **and** SMS, the others by email only):<br>• `identity_verified`: copy from the comms `verified` email.<br>• `limit_reached`: copy from the comms `limit` email. Sent once per user per Lagos day, when a money-out confirm makes `usedToday` reach the daily limit, or on the first `LIMIT_EXCEEDED` refusal of the day.<br>• `verification_review`: from Task 11.<br>• `contact_changed` (Security): copy from the `recover.held` simulation. The SMS is "Settle: your sign-in details changed at {time}. Money can't leave your account until {time tomorrow}. Not you? Open settleme.cash/not-me".<br>• `recovery_complete` (Security): from Task 11.<br>• `account_frozen` (Security): from Task 11. | The designs exist for three. Task 11 draws the rest. | Copy only. |
| D18 | **Public profile.** `GET /public/:username` adds `identityVerified: boolean` (tier ≥ 2). The pay page shows "Identity verified" (comms `verified`: "payers now see Identity verified on your link"). It is not hideable, like `verifiedBank`. | Design. | — |
| D19 | **Vendors.**<br>• **KYC and person screening: Dojah, a founder decision (2026-12-08).** Task 15 builds `packages/adapter-dojah`.<br>• **Address screening: Chainalysis's free sanctions screening API** is a founder decision (2026-12-08). Task 15 builds it, and its live check unblocks Phase 4 crypto withdrawals. | One account and one key cover `KycProvider` and `screenPerson`. A free sanctions list would unblock Phase 4 withdrawals. | Each is one adapter package behind its port. Swapping a vendor changes nothing else. |
| D20 | **No ID needed up to the Tier 1 limits** (founder decision, 2026-12-08).<br>• **Tier 1** is sign-up with the bank-name check and nothing else: no BVN, NIN or document. Its money-out limits are whatever `limit_tiers` tier 1 holds in admin config.<br>• **Identity is asked for in the flow, only when:**<br>&nbsp;&nbsp;(a) a cash-out, send or withdrawal is refused with `LIMIT_EXCEEDED` or `AMOUNT_TOO_LARGE` and a higher tier would allow it, or<br>&nbsp;&nbsp;(b) a Tier 2-only feature is opened (crypto withdrawal, `TIER_REQUIRED`).<br>• **How it is asked:** those refusals carry `detail.verifyTier` and `detail.verifyDailyUsd` (strings: error `detail` is `Record<string, string>`, so it cannot hold a nested object). The web shows "Verify your BVN or NIN to raise it to $X a day" inline, linking to `/settings/verify?return={flow}`, and returns to the flow afterwards.<br>• **Never asked:** at sign-up, as a Home banner or gate, or on any receive path. The Settings › Verify row stays available but is never pushed. The `limit_reached` email (D17) is sent only after a real refusal or after reaching the limit, so it is "at that moment".<br>• **Receiving is never blocked, held or delayed by missing KYC.** Spec §10 asks for limits "per direction". Vision and design say "Getting paid is never paused by a limit". On-chain money can't be refused anyway. **The rule: incoming money is always credited in full and immediately spendable within the out limits. Above `inDailyUsd` it is only flagged (D8 case for ops). It is never held**, because the spec defines no inbound hold, and a hold would be a ledger state we have not designed. | V1 had no KYC. Friction below the line loses users, and the money-out limits already bound the risk. | If a regulator later requires holds on large inbound amounts, the flag case is where the hold would start. That would be a new ledger state, planned separately. |

**Out of scope (founder, 2026-12-08):** changing email or phone while signed in. A contact changes only through account recovery (Task 8), which carries the 24-hour hold and the "It wasn't me" link.

## Global Constraints

- The dependency rule (`contracts ← domain ← application ← {persistence, adapters/*} ← apps/*`) stays enforced by dependency-cruiser (`pnpm depcruise`). Only composition roots import adapters.
- A provider name may appear only in its adapter package, env key names, its webhook route path and the composition roots (`tools/providerNames.test.ts`).
- Every adapter call returns `Outcome` (`ok`, `rejected`, `unknown`) with a 10 s deadline. Provider message text never crosses the port. **`unknown` never raises a tier, completes a recovery or clears a screen.**
- No user id is ever accepted from a request body. Signed-in routes take it from `requireSession`. Recovery routes take the attempt from the `settle_recovery` cookie.
- **PII:**
  - BVN, NIN, addresses and document references are stored only sealed (`FieldCipher.seal`, with `field` labels `users_kyc.bvn`, `users_kyc.nin`, `users_kyc.address`, `identity_checks.number`), with a blind index where lookups need one.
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
4. **A BVN whose name matches the bank name but whose screening answers `review`.** The tier stays the same, a case opens, the number is not recorded in `verified_ids`, and a retry later can still succeed after the case closes (Task 5, test `screening review holds the tier and records nothing`).
5. **The provider times out during a Tier 2 lookup.** `unknown` spends none of the user's 3 daily lookups and records nothing (Task 5, test `an unknown lookup spends no attempt`).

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
  | `VERIFICATION_UNAVAILABLE` | 503 |
  | `VERIFICATION_IN_REVIEW` | 202-style body, status 409 |
  | `TIER_OFF` | 403 |
  | `ACCOUNT_FROZEN` | 423 |
  | `RECOVERY_NO_MATCH` | 422 |
  | `RECOVERY_EXPIRED` | 410 |
  | `RECOVERY_OFF` | 403 |
  | `CONTACT_IN_USE` | 409 |
  | `NOT_ME_USED` | 410 |
  | `UPLOAD_INVALID` | 422 |
- **`NotifyTemplate`** gains `identity_verified`, `limit_reached`, `verification_review`, `contact_changed`, `recovery_complete` and `account_frozen`.
  - Render functions with the D17 copy. The copy for `verification_review`, `recovery_complete` and `account_frozen` is a placeholder line marked `// COPY: Task 11`.
  - SMS is filled only for the three Security templates.
- **`contracts/src/api.ts`:** `PersonName`, `LimitsView` (Task 7), `VerificationView`, `RecoveryStep`, and `identityVerified` on `PublicProfileResponse`.
- The status table is `STATUS` in `apps/api/src/middleware/errors.ts` (a `Record<string, ...>`, so a missing code is not a type error: the `every new error code maps to its status` test is what catches it).

- [ ] **Step 1: Write failing tests:**
  - `limit tiers need inDailyUsd and keep it ascending`
  - `notMeTokenTtlSeconds accepts 30 days`
  - `the migration copies owner-set values and adds the new keys`. This is a persistence test against the real database, in the style of `packages/persistence/src/migration0020.test.ts` (new file `migration0026.test.ts`).
  - `contact_changed renders the not-me link in email and SMS`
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
  - `apps/api/src/routes/testing.ts`, `apps/api/src/types.ts` (the `Fakes` type) and `apps/api/src/compose.ts` (fake wiring)
- Create:
  - `packages/fakes/src/fakeKyc.ts`
  - `packages/fakes/src/conformance/kyc.ts`
  - `packages/fakes/src/conformance/screening.ts`
  - `packages/application/src/compliance/unconfiguredKyc.ts` (+ tests)

**Interfaces:**
- **`KycProvider` and `screenPerson`** as D1 and D2, plus `KycManifest { provider: string; idKinds: Array<"bvn" | "nin">; documents: boolean }`.
- **`createFakeKyc({ db?, store? })`**, using the fake store namespace `kyc`. Test hooks:
  - `setIdentity(kind, number, name: PersonName)`: `lookupId` returns it. An unset number is `rejected("NOT_FOUND")`. A number ending `99` is `unknown`.
  - `submitDocument` returns `providerRef = "doc_" + id`, and the result starts as `pending`.
  - `setDocumentResult(providerRef, status, name)`: what the next `documentResult` returns.
- **`createFakeScreening`** gains `flagPerson(lastName, result: "review" | "blocked")` and `unflagPerson(lastName)`. Everyone else is `clear`. The fake store is shared across tests (commit `09ce243` made every test undo its fake flag overlay and blocked address), so every test that sets an identity, a document result or a flagged person must undo it in `afterEach`: `createFakeKyc` gains `clearIdentity(kind, number)` for the same reason.
- **`createUnconfiguredKyc()`** answers `unknown` to everything, with manifest `{ provider: "unconfigured", idKinds: [], documents: false }`. `createUnconfiguredScreening().screenPerson` answers `unknown`.
- **Conformance suites** `kycConformance(make)` and `screeningConformance(make)`:
  - The result is always a well-formed `Outcome`.
  - `documentResult` on an unknown ref is `rejected` or `unknown`, and never throws.
- **Test routes,** following the existing `POST /v1/_test/screening/block`: they live in `apps/api/src/routes/testing.ts`, are registered only when `PROVIDERS=fake` and `SETTLE_ENV !== "production"` (behind `testRoutesKeyGate` on staging), parse a `Test*Body` from `packages/contracts/src/api.ts`, and act through the `Fakes` handle in `apps/api/src/types.ts`. `POST /v1/_test/users/tier` already exists and stays for tests that need a Tier 2 user without verifying. All new routes are fake-only:
  - `POST /v1/_test/kyc/identity`
  - `POST /v1/_test/kyc/document-result`
  - `POST /v1/_test/screening/person`

- [ ] **Step 1: Write failing tests:**
  - `fake lookup returns the set identity`
  - `a number ending 99 is unknown`
  - `an unset number is NOT_FOUND`
  - `a flagged surname screens as review`
  - `unconfigured kyc and screenPerson answer unknown`
  - Both conformance suites run against the fakes and the unconfigured adapters.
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
  - `packages/domain/src/limits.ts` (+ test)

**Interfaces:**
- `namesMatch(id: PersonName, bankName: string): "match" | "mismatch"` (D3).
- `tierFor(f: { tier2Check: boolean; documentApproved: boolean; hasAddress: boolean }): 1 | 2 | 3`.
- `moneyOutBlock(p: { frozenAt: Date | null; moneyOutLockedUntil: Date | null }, now: Date): null | { code: "ACCOUNT_FROZEN" } | { code: "MONEY_OUT_LOCKED"; unlockAt: Date }`.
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
  - `packages/persistence/src/uow.ts`

**Interfaces:**
- **Tables** (grants follow the app role's pattern in 0021–0024: `GRANT SELECT, INSERT`, plus column-level `UPDATE (...)` for the few mutable columns).
  - **Existing grants to change in this migration:** `settle_app` has only `SELECT, INSERT` on `contacts` (0003), so `replaceContact` and `restoreContacts` need `GRANT DELETE ON contacts TO settle_app`. `users` and `sessions` already have table-level `UPDATE`, so `frozen_at`, `recovery_checked_at`, `tier` and session revocation need no new grant.
  - **`ops_audit`** (insert-only for the ops connection, no `UPDATE` or `DELETE` for anyone): `id`, `at`, `actor`, `action`, `subject_id`, `note`. There is no audit table today (see D14).
  - **`users`**: gains `frozen_at`, `recovery_checked_at`.
  - **`users_kyc`**:
    - columns: `user_id` pk, `bvn_sealed`, `bvn_bidx`, `nin_sealed`, `nin_bidx`, `address_sealed`, `updated_at`
    - all values are nullable
  - **`verified_ids`**: `(kind, number_bidx)` pk, `user_id`, `verified_at`.
  - **`identity_checks`**:
    - columns:
      - `id`, `user_id`
      - `purpose` (`tier2` | `tier3` | `recovery`)
      - `kind` (`bvn` | `nin` | `document`)
      - `number_sealed` (null for a document), `number_bidx` (null for a document)
      - `provider_ref`
      - `status` (`pending` | `matched` | `mismatch` | `not_found` | `screen_review` | `approved` | `rejected` | `review`)
      - `created_at`, `decided_at`
    - `UPDATE (status, decided_at, provider_ref)` only
  - **`compliance_cases`** as D14, with a unique `(user_id, kind, subject_id)` where `status = 'open'`.
  - **`recovery_attempts`**:
    - columns:
      - `id`, `token_sha256` unique, `user_id` (null until resolved; never returned to the client)
      - `bank_account_id`
      - `step` (`bank` | `identity` | `contact` | `awaiting_review` | `done` | `dead`)
      - `identity_tries`, `document_check_id`
      - `new_contact_kind`, `new_contact_value_sealed`
      - `code_hmac`, `code_expires_at`, `code_attempts`
      - `expires_at`, `created_at`
    - retention: purged 30 days after `expires_at` by the existing retention loop: add `"recovery_attempts"` to `RetentionKind` (`packages/ports/src/repos.ts`, currently `rate_events | sign_in_codes | step_up_codes | sessions`) and its `purgeBatch` case in persistence
  - **`contact_changes`**:
    - columns:
      - `id`, `user_id`, `attempt_id`
      - `old_contacts_sealed`, as JSON `ContactRef[]`
      - `new_contact_kind`, `new_contact_bidx`
      - `not_me_token_sha256` unique, `not_me_expires_at`
      - `hold_until`, `created_at`, `undone_at`
  - **`limit_notices`**: `(user_id, lagos_day date)` pk, `kind`.
  - **`receive_notices`**: `(user_id, lagos_day)` pk.
- **Ports:**
  - **`ComplianceRepo`**:
    - `getKyc(userId)`, `setIdNumber(userId, kind, sealed, bidx)`, `setAddress(userId, sealed)`
    - `claimVerifiedId(kind, bidx, userId): Promise<"claimed" | "already_mine" | "taken">`
    - `insertCheck`, `decideCheck(id, status, at)`, `pendingDocuments(limit)`
    - `openCase(c): Promise<boolean>` (false if one is already open), `listCases(status)`, `closeCase(id, by, note, at)`, `audit(row)`
    - Opening a case **always raises an alert**, like Phase 4's `needs_review` (`log.error("compliance.case_opened", { caseId, kind })`, ids only), because until Phase 6 nobody reads a case list unprompted. It alerts on the call that opened the case, not on a duplicate that returned false.
    - `markLimitNotice(userId, day, kind): Promise<boolean>`, `markReceiveNotice(userId, day): Promise<boolean>`
  - **`RecoveryRepo`**:
    - `insertAttempt`, `attemptByToken(sha, now)` (null when expired or dead), `advanceAttempt(id, fromStep, patch): Promise<boolean>`
    - `bankAccountOwners(bankCode, bidx): Promise<Array<{ userId: string; bankAccountId: string; accountName: string; verified: boolean }>>`
    - `insertContactChange`, `contactChangeByToken(sha)`, `markUndone(id, at): Promise<boolean>`
  - **`AccountRepo`** gains:
    - `replaceContact(userId, kind, value)`
    - `restoreContacts(userId, contacts)`
    - `revokeAllSessions(userId, at)`
    - `setFrozen(userId, at | null)`
    - `extendMoneyOutLock(userId, until)` (sets `max(existing, until)`)
    - `setTier(userId, tier)` (new: only the fake users store has a `setTier` today)
    - `setRecoveryChecked(userId, at)`
  - **`CashoutProfile`** gains `frozenAt`.

- [ ] **Step 1: Write failing repo tests (real Postgres):**
  - `claimVerifiedId refuses another user's number`
  - `a second open case of the same kind and subject is not opened`
  - `attemptByToken ignores expired attempts`
  - `extendMoneyOutLock never shortens a lock`
  - `revokeAllSessions revokes every session`
  - `the app role cannot update a check's number`
  - `sealed columns never hold plaintext`: insert a known number and grep the row.
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/persistence`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(persistence): identity checks, cases, recovery attempts and freezing`.

### Task 5: Tier 2 verification

**Files:**
- Create: `packages/application/src/compliance/verifyId.ts`, `packages/application/src/compliance/screenPerson.ts` (+ tests)
- Modify: `packages/application/src/index.ts`, `apps/worker/src/loops/outbox.ts` (the topic table)
- Create: `apps/worker/src/handlers/notifyCompliance.ts` (+ test), topic `notify.compliance`, for `identity_verified`, `limit_reached` and `verification_review` (email only, to the user's current email contact).
- **`notifySecurity` today** (`apps/worker/src/handlers/notifySecurity.ts`, topic `notify.security`, `NOTIFY_SECURITY` in `transfers/withdrawAddresses.ts`) accepts only the template `withdraw_address_added` with payload `{ template, userId, addressId, channel }` and reads the user's **current** contacts. Generalise it for `contact_changed`, `recovery_complete` and `account_frozen`: one message per channel; payloads carry ids only (`changeId` and `channel`), never a contact, name or token; and **recipients come from the contact change's sealed snapshot** (`old_contacts_sealed` for `contact_changed`, the restored contacts for `account_frozen`, the new contact for `recovery_complete`), because after recovery `contactsOf(userId)` returns only the new contact.

**Interfaces:**
- `verifyTier2(deps, userId, { kind: "bvn" | "nin", number }): Promise<Outcome<{ tier: 2 } | { review: true }>>`
  1. `tier2Enabled` (`TIER_OFF`); the user is at tier 1 (a no-op `ok({ tier })` if already ≥ 2); the number is 11 digits (`VALIDATION`).
  2. Rate limit (D6): count this user's `identity_checks` since `lagosDayStart`. An `unknown` answer writes no check, so it spends nothing.
  3. `kyc.lookupId`:
     - `rejected NOT_FOUND` → check `not_found`, `ID_NOT_FOUND`
     - `unknown` → `VERIFICATION_UNAVAILABLE`, nothing written
  4. `namesMatch` against the user's verified bank account name; any of their verified accounts may match. A mismatch → check `mismatch`, `ID_MISMATCH`.
  5. `screening.screenPerson`:
     - `unknown` → `VERIFICATION_UNAVAILABLE`, nothing written
     - `review` or `blocked` → check `screen_review`, open case `person_screen`, enqueue `verification_review`, return `ok({ review: true })`
  6. In one transaction: `claimVerifiedId` (`taken` → `ID_IN_USE`, and the check is `mismatch`), `setIdNumber`, the check `matched`, `setTier(2)`, enqueue `identity_verified`.
- The confirm path holds the user row lock (`lockCashoutProfile`), so two concurrent verifications serialise.

- [ ] **Step 1: Write failing tests:**
  - `a matching BVN raises the tier and sends identity_verified`
  - `a NIN works the same`
  - `a mismatched name is ID_MISMATCH and the tier stays 1`
  - `a number verified on another account is ID_IN_USE`
  - `an unknown lookup spends no attempt` (Review Focus 5)
  - `screening review holds the tier and records nothing` (Review Focus 4): no `verified_ids` row, a case is open, and after `closeCase` a retry succeeds
  - `a fourth lookup in one Lagos day is RATE_LIMITED`
  - `tier2Enabled off is TIER_OFF`
  - `the number never appears in logs`: capture the logger
- [ ] **Step 2:** Run `pnpm turbo test --filter=@settle/application`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(compliance): Tier 2 with BVN or NIN, name match and person screening`.

### Task 6: Tier 3 and document checks

**Files:**
- Create:
  - `packages/application/src/compliance/verifyDocument.ts`
  - `packages/application/src/compliance/documentPoll.ts`
  - `apps/worker/src/loops/kycPoll.ts`
  - `tools/ops/` (package `@settle/tool-ops`: `cases`, `case:close`, `kyc:decide`, `unfreeze`; root scripts `ops:*`), all with tests
- Modify: `apps/worker/src/worker.ts`, `apps/worker/src/health.ts` (add `"kyc"` to `HealthLoop`), `apps/worker/src/types.ts` (`kycPollIntervalMs`, default 60 000), `package.json` (root scripts `ops:*` and the `depcruise` path list, which names `tools/escrow tools/config` explicitly), `pnpm-workspace.yaml` (lists each tool: add `tools/ops`)

**Interfaces:**
- `submitTier3(deps, userId, { address, front, back?, selfie }): Promise<Outcome<{ checkId: string }>>`
  - Requires `tier3Enabled` (`TIER_OFF`) and tier 2 (`TIER_REQUIRED`).
  - Validates the address shape and the images (D16; `UPLOAD_INVALID`).
  - Rate limit (D6): at most 3 `document` checks per user since `lagosDayStart`.
  - `submitDocument`: `unknown` → `VERIFICATION_UNAVAILABLE`, and nothing stored.
  - Then store the address sealed and insert a `pending` `document` check with the `providerRef`.
- `pollDocuments(deps): Promise<boolean>` runs from the worker loop `kycPoll` every 60 s, for at most 50 checks per tick. **It follows the Phase 4 poll contract** (`pollEvery` in `worker.ts`, `resolveTransfers` in `transfers/resolve.ts`): it returns `false` if any check threw or any `documentResult` came back `unknown`, and only a clean pass beats the heartbeat, so a vendor outage shows as a stale `kyc` loop rather than a silent one. One check's failure is logged (ids only) and the pass goes on. The loop is registered as `pollEvery("kyc", "kyc.poll", createKycPoll(deps))` beside `payouts` and `transfers`. For each pending check, `documentResult`:
  - `approved` + `namesMatch` (against the bank name) + `screenPerson` `clear` → the check is `approved`, and the result is applied:
    - purpose `tier3`: `setTier(3)` and enqueue `identity_verified`
    - purpose `recovery`: hand to `completeRecovery` (Task 8)
  - `approved` with a mismatch, or `review`, or a screen `review`/`blocked` → the check is `review`, a case `document_review` opens, and `verification_review` is enqueued.
  - `rejected` → the check is `rejected`, and `verification_review` is enqueued with the refusal variant.
  - `pending` or `unknown` → leave it. After 72 h pending, open a `document_review` case once.
- **The ops tool** (`tools/ops`, package `@settle/tool-ops`) follows `tools/config`: root scripts run `turbo build --filter=@settle/tool-ops` and then `node tools/ops/dist/<name>-cli.js`, and it connects with the owner `DATABASE_URL` (as `config:set` does), not the app role.
- `ops kyc:decide <checkId> approve|reject --note`:
  - **approve** applies the same effect as an automatic approval, idempotently.
  - **reject** marks the check `rejected` and notifies.
  - Both close the case and write an audit row.
- `ops unfreeze <username> --note` clears `frozen_at` and closes the `not_me` case.
- `ops cases [--open]` lists cases, ids only, with no PII.

- [ ] **Step 1: Write failing tests:**
  - `tier 3 needs tier 2 first`
  - `a PDF is UPLOAD_INVALID`, and so is a 6 MB JPEG
  - `the images are never stored`: assert no column or table received the bytes, and the fake received them once
  - `an approved document raises to tier 3`
  - `a name mismatch on the document opens a review case`
  - `kyc:decide approve completes a pending recovery`: written with Task 8's fixture, and marked `it.todo` until Task 8 lands
  - `a document pending 72 hours opens one case`
  - `unfreeze clears the freeze and audits it`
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

**Interfaces:**
- Every inline `moneyOutLockedUntil` check is replaced by `moneyOutBlock` (D9): `payouts/quote.ts`, `payouts/confirm.ts`, `transfers/quote.ts` (`priceAndStore`) and `transfers/confirm.ts` (`gates`). `payouts/options.ts` reads the lock for display: `CashoutOptions` gains `frozen: boolean` there, and the Home banner reads it (Task 12). `ACCOUNT_FROZEN` carries no detail; `MONEY_OUT_LOCKED` keeps `{ unlockAt }`.
- `limitsView(deps, userId): Promise<LimitsView>`:
  - `LimitsView = { tier; out: { dailyUsd; perTxUsd; usedTodayUsd; remainingUsd; resetsAt }; tiers: Array<{ tier; dailyUsd; label }>; next: { tier; dailyUsd } | null; moneyOut: { frozen: boolean; lockedUntil: string | null } }`
  - Amounts are micro-USD strings, as in the Phase 3 options.
  - `label` comes from the country config: T1 "Bank name verified", T2 "BVN or NIN", T3 "ID document".
- After a confirm (cash-out or transfer) commits, if `usedToday ≥ daily`, `markLimitNotice(day, "reached")` and enqueue `limit_reached`. A `LIMIT_EXCEEDED` refusal does the same; the notice is marked once per day.
- `recordDeposit`, after crediting a user (not a Settle-origin transfer credit): if `receiveCrossesThreshold` and `markReceiveNotice`, open the case `receive_over_threshold` with `subject_id = lagos_day`. It **never** affects the credit, its timing or its availability (D20).
- **D20 verify hint:** `LIMIT_EXCEEDED` and `AMOUNT_TOO_LARGE` refusals from cash-out, send and withdraw quotes and confirms, and the withdraw `TIER_REQUIRED`, gain `detail.verifyTier` and `detail.verifyDailyUsd` (strings, as `detail` is `Record<string, string>`).
  - It is omitted when no higher tier would allow the amount, or when `tier2Enabled` is off (or `tier3Enabled`, for a Tier 2 user).
  - It is built by one helper, `verifyHint(tier, limits, flags, amount): Record<string, string>` (empty when omitted), in `compliance/limits.ts`, and merged into the refusals' detail where `LIMIT_EXCEEDED` and `AMOUNT_TOO_LARGE` are built: the `refusalOf`-style switches in `payouts/quote.ts` (line ~28) and `transfers/quote.ts` (line ~44), and the withdraw `TIER_REQUIRED` in `transfers/withdrawAddresses.ts` (`withdrawalsAllowed`).

- [ ] **Step 1: Write failing tests:**
  - `a tier 1 user with no identity on file can cash out and send within limits` (Review Focus 0): no `users_kyc` row; both confirms succeed, and no refusal carries `verifyDailyUsd`
  - `a limit refusal carries the next tier as a verify hint`
  - `no verify hint when no tier would allow the amount`
  - `a tier 1 receive over inDailyUsd is credited in full and immediately available`
  - `a frozen account cannot cash out, send or withdraw`: three tests, one per confirm
  - `a confirm after recovery is refused` (Review Focus 3): quote, then extend the lock in another transaction, then confirm → `MONEY_OUT_LOCKED`
  - `reaching the daily limit sends one limit_reached a day`
  - `limitsView shows remaining and the next tier`
  - `crossing the receive threshold opens one case and still credits`
  - `a send credit does not count toward the receive threshold`
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Phase 3 and 4 tests must stay green. Expected: pass.
- [ ] **Step 4:** Commit `feat(limits): one money-out block, a limits view and a receive threshold`.

### Task 8: Account recovery

**Files:**
- Create: `packages/application/src/recovery/attempt.ts`, `packages/application/src/recovery/complete.ts` (+ tests)
- Modify: `packages/application/src/index.ts`

**Interfaces:** all return `Outcome`, and every failure before identity is `RECOVERY_NO_MATCH`.
- `startRecovery(deps, { ip }): Promise<Outcome<{ token: string }>>`. Requires `recoveryEnabled` (`RECOVERY_OFF`). Rate limit: 10 per IP per hour.
- `recoveryBank(deps, token, { bankCode, accountNumber })`:
  - Resolve with `BankDirectory`.
  - Look up `bankAccountOwners` by blind index. Exactly one owner with a `verified` account is required; anything else silently sets `user_id` null.
  - Always advance to `identity`.
  - An unresolvable bank → `BANK_ACCOUNT_UNRESOLVED`. That is not about Settle, so it may say so.
- `recoveryIdentity(deps, token, { kind, number })`:
  - D11 rules and the D6 limits. A null user, a mismatch or a different number → `identity_tries + 1` and `RECOVERY_NO_MATCH`; the third failure sets `dead`.
  - `unknown` → `VERIFICATION_UNAVAILABLE`, and no try is spent.
  - A pass → step `contact`.
- `recoveryDocument(deps, token, { front, back?, selfie })`:
  - Sets `document_check_id`, purpose `recovery`, and step `contact`.
  - A null user still "succeeds" here: the check is stored against no user and is later rejected by ops. That keeps the answer uniform.
- `recoveryContact(deps, token, { kind, value })`:
  - Normalise the contact.
  - A contact belonging to any user other than the attempt's → `CONTACT_IN_USE`, worded "This email or phone can't be used. Try another."
  - Send a 6-digit code (the sign-in code rules: 10 minutes, 3 tries).
- `recoveryVerify(deps, token, { code, userAgent })`:
  - If identity passed, `completeRecovery` returns `{ session }`.
  - If a document is pending, set step `awaiting_review` and return `{ awaitingReview: true }`.
- `completeRecovery(deps, attemptId)` is D12, idempotent per attempt.
- `recoveryCheckup(deps, userId)` sets `recovery_checked_at` (the `settings.recovery` "They're all still mine").

- [ ] **Step 1: Write failing tests:**
  - `a full BVN recovery signs in on a new session with a 24 hour hold`
  - `every old session is revoked`
  - `old contacts get contact_changed with a not-me link, and the new contact gets recovery_complete`
  - `an unknown bank account and a wrong BVN give the same answer`
  - `a bank account on two users is no match` (Review Focus 1)
  - `a user with a verified NIN must give the same NIN`
  - `three failed identity tries end the attempt`
  - `an expired attempt is RECOVERY_EXPIRED`
  - `a document recovery waits for approval, then completes from the worker`: this enables Task 6's todo
  - `a contact on another account is CONTACT_IN_USE`
  - `recovery never raises a tier`
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement. Run the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(recovery): bank plus identity, a new contact and a 24-hour hold`.

### Task 9: "It wasn't me" and freezing

**Files:**
- Create: `packages/application/src/recovery/notMe.ts` (+ test)

**Interfaces:**
- `notMe(deps, { token }): Promise<Outcome<{ frozen: true; restored: ContactRef[] }>>` (D13), one transaction.
  - It restores contacts **only if** this change is the user's latest and not undone. A token from an older change freezes and opens the case, but restores nothing.
  - A second use → `NOT_ME_USED`, with nothing changed.
- `notMeStatus(deps, token): Promise<"live" | "used" | "expired">` (for the page's first paint; it changes nothing).

- [ ] **Step 1: Write failing tests:**
  - `not me restores the old contacts, signs out everywhere and freezes`
  - `pressing it twice is NOT_ME_USED`
  - `an older change's token freezes but restores nothing newer` (Review Focus 2)
  - `an expired token is refused`
  - `account_frozen goes to the restored contacts`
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
  - `apps/api/src/middleware/rateLimit.ts` (new `RATE` rules; the recovery start limit of 10 per IP per hour and the verify routes' per-IP and per-user rules)
  - `packages/application/src/profile/profile.ts` (`Me` gains `frozen` and `moneyOutLockedUntil`; `PublicProfile` gains `identityVerified`), `packages/ports/src/repos.ts` and `packages/persistence/src/repos/accountRepo.ts` (`getPublicProfile` also selects `users.tier`), `packages/contracts/src/api.ts` (`PublicProfileResponse`)
  - `apps/api/src/types.ts`

**Interfaces:**
- **Signed in:**
  - `POST /v1/verify/id {kind, number}`
  - `POST /v1/verify/document` (multipart, plus an `address` JSON field)
  - `GET /v1/verify` → `VerificationView { tier; pending: { checkId; since } | null; inReview: boolean; idKinds: string[]; tier3Enabled: boolean }`
  - `GET /v1/limits` → `LimitsView`
  - `POST /v1/me/recovery-checkup`
- **Unauthenticated:** the cookie is set on start and cleared on done or dead. `SameSite=Strict`, `Path=/v1/recovery`.
  - `POST /v1/recovery/start`
  - `/bank`, `/identity`, `/document`, `/contact`, `/verify`
  - The response always carries `{ step }` and never a user id, name or masked contact.
  - `GET /v1/not-me/status?t=`
  - `POST /v1/not-me {token}`
- **`GET /v1/me`** already returns `tier`; it gains `frozen`, `moneyOutLockedUntil`, and **`paused: { sends: boolean; payouts: boolean }`** read from the resolved `feature_flags` (`sendsPaused`, `payoutsPaused`) for the paused banner (founder request, 2026-12-08). Route test: `me reports paused sends and payouts`.
- **`GET /public/:username`** gains `identityVerified` (`tier >= 2`). There is no `public_profiles` view: the profile is built in `profile.ts` from `AccountRepo.getPublicProfile`.
- **`requestLog`** needs no change: it already logs only method, route pattern, status and time (never body, query or raw path). The test below pins that for the new routes.

- [ ] **Step 1: Write failing route tests:**
  - `verify id needs a session`
  - `a recovery response never contains a name or contact`: scan the JSON of every step
  - `the recovery cookie is httpOnly, Strict and path-scoped`
  - `not-me status does not change anything`
  - `public profile shows identityVerified for tier 2`
  - `verify, recovery and not-me bodies are never logged`
  - `ACCOUNT_FROZEN is 423`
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
- **`recover.id`:** add the refusal "We couldn't match these details to a Settle account. Check the bank account and number, or use a photo of your ID." with tries left, plus the dead state: "For your safety, this attempt has ended. Start again in a few minutes."
- **`recover.photo`:** a real capture step: front, optional back, then selfie, each with retake. Then "Sent for checking."
- **`recover.waiting`** (new): after the contact is verified on the photo route: "We're checking your ID. Most are done within an hour, always within a day. We'll message {masked new contact} when you're back in."
- **`recover.notme.used`** (new): "This was already handled. Your money is safe."
- **`recover.notme.expired`** (new): "This link has expired. If something looks wrong, contact us." The support address is `support@settleme.cash` (founder, 2026-12-08); put it in config/copy once, as a mailto link.
- **`settings.verify`:**
  - refusal states: mismatch (offers the document route when `tier3Enabled`, else "contact us"), in use, couldn't check, too many tries today
  - the in-review state, with the D4 copy
- **`settings.tier3`** (new), in three steps: address, then the document and selfie capture (shared with `recover.photo`), then pending. The done state reuses `settings.verified` with the Tier 3 numbers.
- **The D20 in-flow verify prompt** in `cashout.amount`, `send.amount` and `crypto.amount` as a refusal state: "You can move ${remaining} more today. Verify your BVN or NIN to raise it to ${next} a day." with a quiet "Verify" link. Plus the `TIER_REQUIRED` state on the crypto disclosure, and `settings.verified` with "Back to {flow}". **No** prompt in `signup.*`, `home.*` or `pay.*`.
- **`home.paused`** (founder request, 2026-12-08): a quiet banner when an admin kill switch is on. Sends paused: "Sending is paused right now. Your dollars are safe." Cash-outs paused: "Cash-outs are paused right now. Your dollars are safe." Both: one line covering both. The affected button(s) are disabled with the same line; receiving and the balance are unchanged. Draw it next to `home.frozen` and `home.held` so the three read as one family; if more than one applies, frozen wins, then held, then paused.
- **`home.frozen`** (new Home state): a quiet banner, "Money can't leave your account while we check something. Your balance is safe. We'll email you." Cash out and Send are disabled.
- **`home.held`** already exists (Phase 4: the Home banner at `settle-app.html` line ~2353 and `locked-banner` in `apps/web/app/(app)/home/page.tsx`, fed by `/cashout/options`). Check it still reads right next to `home.frozen`; no new state.
- **The pay page trust list** gains "Identity verified" for Tier 2+.
- **`settle-comms.html`:** emails for `verification_review` (in review, and refused), `recovery_complete`, `account_frozen` and `contact_changed`. Their copy becomes the D17 copy: replace the `// COPY: Task 11` placeholders from Task 1 in the same commit.

Every new view works in Paper and Dark, fits 400px with no sideways scroll, and has an entry in the screen's sub-nav and the states gallery.

- [ ] **Step 1:** Add the views. Check each one in light and dark, at 400px and at desktop width.
- [ ] **Step 2:** Run `grep -niE "dojah|smile|chainalysis|onswitch" docs/v2/design/*.html`. Expected: no hits.
- [ ] **Step 3:** Update the Task 1 template copy and run `pnpm turbo test --filter=@settle/contracts`. Expected: pass.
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
  - The Settings index, `apps/web/app/(app)/settings/page.tsx` (a client page: a `.nrows` list holding the Privacy `Link.nrow`, then the crypto disclosure for `canWithdraw`): add rows Limits, Verify (or "Verified, Tier N") and Recovery beside Privacy. Its `SettingsMe` type gains `tier`.
  - Home (`apps/web/app/(app)/home/page.tsx`): the held banner already exists; add the frozen banner from `CashoutOptions.frozen`, and the paused banner from `GET /v1/me` `paused` (precedence frozen > held > paused; e2e `a paused send shows the banner and disables Send`, resetting the flag in `finally`)
  - The pay page's trust list: `apps/web/components/TrustBlock.tsx`, `apps/web/lib/pay.ts` (`trustRows`) and `apps/web/lib/server.ts` (the profile type), for "Identity verified"
  - `apps/web/lib/copy.ts`, and the per-flow error words: `LOCAL_COPY` in `apps/web/lib/api.ts` (cash-out), `sendErrorMessage` in `apps/web/lib/send.ts`, `cryptoErrorMessage` in `apps/web/lib/crypto.ts` (add `ACCOUNT_FROZEN` and the `LIMIT_EXCEEDED` verify line to each)

**Interfaces:**
- Consumes `GET /v1/verify`, `POST /v1/verify/id`, `POST /v1/verify/document`, `GET /v1/limits`, `POST /v1/me/recovery-checkup`, `GET /v1/me` (`tier`, `frozen`, `moneyOutLockedUntil`) and `GET /v1/cashout/options` (`frozen`).
- **`IdCapture`:**
  - Uses `<input type="file" accept="image/jpeg,image/png" capture>` for the ID and `capture="user"` for the selfie.
  - Downscales on the client to at most 2000px JPEG before upload, staying under 5 MB.
  - Never stores images in local storage.
- ID names come from `idKinds` in the API, never from literals in components.
- **Phase 4's `moneyOutFailure(e, phase, words)`** (`apps/web/lib/send.ts`) returns a string and treats any answer with a real server code as a refusal that keeps its own words (so `ACCOUNT_FROZEN`, `MONEY_OUT_LOCKED` and the verify line are refusals, never "unclear"). The inline verify link therefore cannot come from that string: add `verifyPromptOf(e: unknown): { text: string; href: string } | null` in `apps/web/lib/verify.ts`, which reads `ApiError.detail.verifyDailyUsd`, and have the three money-out pages render it beside the error.
- **The D20 in-flow prompt:**
  - Cash-out, Send and the crypto withdraw flow (Phase 3/4 pages) show the inline line "Verify your BVN or NIN to raise it to ${nextDailyUsd} a day" whenever a refusal carries `detail.verifyDailyUsd`.
  - It links to `/settings/verify?return=/cash-out` (or `/send`, or `/settings/crypto`).
  - After verifying, `settings.verified` has a "Back to {flow}" button that returns there. The `return` value is validated against an allowlist of the three paths: `/cash-out`, `/send` and `/settings/crypto` (the withdraw flow lives on the crypto settings page).
  - Sign-up, Home and every receive or pay page never render a verify prompt.

- [ ] **Step 1: Write failing tests:**
  - **unit:** `limits copy shows used of daily and the reset time`; `verify maps each error code to the Task 11 copy`; `the return path accepts only the three flows`
  - **e2e:**
    - `a new user signs up, receives, cashes out and sends without ever being asked for ID` (Review Focus 0): asserts no element with the verify prompt text appears and the URL never matches `/settings/verify`
    - `a tier 1 cash-out over the limit offers verify, and verifying returns to cash out`
    - `a tier 1 user verifies a BVN and sees $2,000 a day`: the fake identity is set via the test route
    - `a mismatched BVN shows the mismatch state`
    - `a flagged surname shows the review state`
    - `limits page shows used and remaining`
    - `a frozen user sees the banner and cannot open cash out`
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
- The `/recover` steps mirror `recover.start` → `bank` → `id` or `photo` → `contact` → `held` or `waiting`.
- The `held` view shows the unlock time from `GET /v1/me` after the new session is set.
- `/not-me?t=` calls `GET /v1/not-me/status` first. A live token shows one button, "Stop it", which calls `POST /v1/not-me`. Then it shows `recover.notme`; otherwise the used or expired view.
- The flow lives on the main app origin, so the API cookie path rules hold.
- The recovery code step cannot reuse the `StepUpCode` component (`apps/web/components/StepUpCode.tsx`): it is bound to a signed-in `StepUpPurpose` and subject and calls `requestStepUpCode`. Copy its look (heading, 6-digit field, "Send a new code") and the field behaviour of `apps/web/app/signin/page.tsx` instead.

- [ ] **Step 1: Write failing e2e tests:**
  - `a user recovers with bank and BVN, lands on the held screen and cannot cash out`
  - `a wrong BVN three times ends the attempt`
  - `photo recovery waits, then the user can sign in with the new email after kyc:decide approve`: use the test route equivalent of the ops command
  - `the old email's not-me link freezes the account and signs out the new session`
  - `opening the not-me link twice shows already handled`
- [ ] **Step 2:** Run `pnpm --filter @settle/web e2e`. Expected: FAIL.
- [ ] **Step 3:** Implement. Run it again, then the full pipeline. Expected: pass.
- [ ] **Step 4:** Commit `feat(web): account recovery and it wasn't me`.

### Task 14: Composition, ADR, runbook and roadmap

**Files:**
- Modify: `apps/api/src/compose.ts`, `apps/worker/src/compose.ts`, `docs/superpowers/plans/2026-11-16-settle-v2-roadmap.md`
- Create:
  - `docs/adr/0013-identity-checks-and-recovery.md` (0012 is `0012-outgoing-transfers.md`)
  - `docs/runbooks/compliance.md` (it must include: a KYC vendor outage turns worker `/healthz` red after about 3 minutes, by design, matching Phase 4's poll contract; what to check and that no money is affected — controller ruling, 2026-12-08)

**Interfaces:**
- **Wiring:**
  - `PROVIDERS=fake` → `createFakeKyc` and the fake screening.
  - `PROVIDERS=real` → `createUnconfiguredKyc` and `createUnconfiguredScreening`. Task 15 swaps in Dojah when its env keys are present, and keeps unconfigured when they are absent.
  - Both apps get `kyc`. The worker registers `kycPoll` through `pollEvery`, with its heartbeat and a health limit of `3 * kycPollIntervalMs + handlerMs` (about 3 minutes). Like `payouts` and `transfers`, it is worker health only (`/healthz`); the api's `/readyz` does not require it.
- **The ADR** records:
  - D1–D5: the port split, our name match, one ID per account, storing no returned PII
  - D10–D13: silent account resolution, the hold, the not-me token's lifetime
  - fail-closed `unknown`
- **The runbook** covers:
  - reading and closing cases
  - `kyc:decide`
  - unfreezing after a `not_me` (call the old contact first; never unfreeze on an inbound request alone)
  - what to do when the vendor is down: nothing; users retry
  - where the vendor holds images, and how to request their deletion
- **Roadmap:** mark Phase 5 done, and note D20 (no ID up to Tier 1) as a standing product rule.

- [ ] **Step 1:** Write a failing composition test: `real providers without a kyc vendor answer VERIFICATION_UNAVAILABLE and never raise a tier`.
- [ ] **Step 2:** Implement and write the docs. Run the full pipeline plus `pnpm --filter @settle/web e2e`. Expected: pass.
- [ ] **Step 3:** Commit `chore(p5): composition, ADR and compliance runbook`.

### Task 15: Real adapters (Dojah decided; the live check waits for the founder's keys)

**Gate:**
- Steps 1–3 need no account. Build from Dojah's public API documentation. The fixtures are hand-built from the documented shapes and marked "from docs, verify on staging".
- Step 4 needs the founder to have opened the Dojah account and put `KYC_API_KEY` and `KYC_APP_ID` on the server. Claude never asks for or prints them.
- The Chainalysis address adapter is built too (founder confirmed, D19). Its live check needs the founder's free API key on the server; until it passes, withdrawals stay fail-closed.

**Files:**
- Create:
  - `packages/adapter-dojah/` implementing `KycProvider` and `screenPerson`
  - `packages/adapter-chainalysis/` implementing `screenAddress`
  - each with contract tests over recorded, PII-scrubbed fixtures marked "from docs, verify on staging"
- Modify: both `compose.ts` files, `packages/config/src/env.ts` (env keys `KYC_API_KEY`, `KYC_APP_ID`, `ADDRESS_SCREENING_API_KEY`), and `tools/providerNames.test.ts`

**Interfaces:**
- Each adapter passes `kycConformance` or `screeningConformance` (Task 2).
- **Status mapping:**
  - only an explicit "no record" is `rejected("NOT_FOUND")`
  - timeouts, 5xx and unknown statuses are `unknown`
  - a sanctions hit is `blocked`, and any "possible match" is `review`
- Names are parsed into `PersonName`. A provider that returns only a full name is split as last token = last name and first token = first name; the rest is middle.

- [ ] **Step 1:** Write failing contract tests against the fixtures, including `a timeout is unknown` and `a possible match is review`.
- [ ] **Step 2:** Implement and wire. Run the full pipeline. Expected: pass.
- [ ] **Step 3:** Commit `feat(adapters): Dojah identity and person screening` and `feat(adapters): Chainalysis address screening`.
- [ ] **Step 4 (founder, on staging):** one real BVN check of the founder's own number, and one address screen of a known-clean address. Then flip `tier3Enabled` only after a real document check passes.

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
- **Rate limits:** the per-user daily caps count `identity_checks` since `lagosDayStart` (the 3-per-pair pattern), so `unknown` spends nothing; per-IP limits use `RATE` rules in `rateLimit.ts`.
- **Error detail:** `detail` is `Record<string, string>`, so the D20 hint is `verifyTier` and `verifyDailyUsd`.
- **Web refusals:** `moneyOutFailure` returns a string, so the verify link comes from `verifyPromptOf(e)`.
- **Alerts and polls:** compliance cases always alert (as `needs_review` does), and `kycPoll` follows the `ok=false` heartbeat contract (an `unknown` result withholds the beat).
- **Not affected:** `NOTE_MAX_CHARS=80` and the excess-fee flag (this phase posts nothing to the ledger and carries no notes).
- **Audit log:** none exists, so Task 4 adds `ops_audit`. `settle_app` has no `DELETE` on `contacts`; Task 4 grants it.
