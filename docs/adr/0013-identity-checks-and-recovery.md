# ADR 0013: Identity checks, tiers and account recovery

Status: accepted for Phase 5 (Compliance, tiers and recovery). Covers decisions D1 to D6, D10 to D13 and D18 to D20 of
the Phase 5 plan (`docs/superpowers/plans/2026-12-08-settle-v2-p5-compliance-tiers-recovery.md`), with its
2026-12-08 amendment (Tier 2 = NIN and BVN; our own sanctions list) and the rulings R1 to R13. Builds on ADR 0004
(unknown outcomes), ADR 0007 (config), ADR 0009 (field encryption) and ADR 0012 (withdrawals and screening).
The procedures are in `docs/runbooks/compliance.md`.

## Context

Phase 5 lifts money-out limits for people who prove who they are, and lets someone who lost their sign-in contact
get back in. Both run on paid, slow and sometimes absent outside checks, and both are what an attacker aims at: a
stolen identity raises limits ten-fold, and a recovery hands over the account. Every rule below takes the fail-closed
option for money and identity, and never lets an answer say whether an account exists.

## Decisions

### The ports return facts; the judgements are ours (D1, D2)

- `KycProvider` has `lookupId` (a name and a date of birth for a number), `confirmId` (does this name and date of
  birth belong to this BVN; it never returns the record), `submitDocument` and `documentResult`. Its manifest says
  which kinds each answers (`idKinds`, `confirmKinds`) and whether documents are offered.
- `ScreeningProvider` gains `screenPerson` next to Phase 4's `screenAddress`.
- Every call answers `Outcome` (`ok`, `rejected`, `unknown`) within 10 s. Provider text never crosses the port.
  **`unknown` never raises a tier, completes a recovery or clears a screen**; it records nothing and spends no try.
- The vendor is Dojah for `KycProvider` and `screenPerson` (founder decision; Task 15, `packages/adapter-dojah`).
  Real mode wires it when both `KYC_API_KEY` and `KYC_APP_ID` are set. With either missing, it wires
  `createUnconfiguredKyc` and the unconfigured person screen, and the api and worker each log one `kyc.unconfigured`
  line at boot: every check is `unknown`, the verify page offers no ID kind, and no tier is raised (pinned by the api
  composition test `real providers without a kyc vendor answer VERIFICATION_UNAVAILABLE and never raise a tier`).
  `screenAddress` is always our sanctions list. The adapter only calls the production host: a sandbox answer is mock
  data and must never raise a tier.
- **Documents on the vendor's direct API (Task 15):** the face match and the document analysis answer at once, and
  the vendor keeps nothing to poll. `submitDocument` makes both calls and derives the verdict; the verdict travels
  in the `providerRef` (`doc_{checkId}:{approved|review|rejected}`), which the api stores and the worker's poll
  reads back. The name the analysis read is never stored (D5), so `documentResult` always answers `name: null`, and
  the poll holds every document that is not rejected for a person (`document_review`). A clean Tier 3 or recovery
  document therefore always waits for review with this vendor; automatic approval needs a way to carry the name
  that does not store it. The verdict in the `providerRef` is not authenticated: it is trusted only because the
  name is always null. Before any change returns a name, the verdict must be authenticated (an HMAC over
  `checkId:status`, or a sealed column). A reference the adapter never minted answers `unknown`, never a refusal.
  A different face is refused only when scored below 60 on clean images (the vendor's lower cutoff); between 60 and
  the `match` cutoff, or with an image flag set or missing, a person looks.
- **Full-name split not built:** no endpoint the adapter uses returns the name as one string (the NIN lookup returns
  first, middle and last; the analysis name is never stored). A future endpoint swap that returns one string must
  add the split rule from the brief, with tests.

### Our name match (D3)

`namesMatch(idName, bankName)` is a domain rule: it is a match when the ID's first and last names both appear among
the bank name's tokens, in any order; extra bank tokens are allowed, and a one-token bank name is a mismatch.

**Tokenising as built:** case and diacritics are removed, apostrophes are removed, and a name is split on **any
character that is not a letter or a digit**. The decision text said "split on spaces and hyphens"; the code is
kept, so "Okafor,Ada" matches. It only separates words the bank already wrote, so it accepts nobody the bank did not
name. A namesake with the same first and last name passes the name step; they would still need that person's ID
number.

### One ID, one account; no returned PII stored (D5)

- `verified_ids(kind, number_bidx)` is the primary key. A number verified for another user is `ID_IN_USE`. Tier 2
  claims the NIN and the BVN in one transaction: if either is taken, neither is claimed or stored.
- Numbers are stored sealed with a blind index (ADR 0009), never logged. **The name and date of birth a provider
  returns are never stored**: they feed the match, the BVN confirmation and the screen, then are dropped. We keep the
  number and that it matched.
- Document images go straight to the vendor and are never written to our database, disk or logs. The vendor holds
  them (the runbook says how to ask for their deletion).

### Tier 2 is a NIN lookup plus a BVN confirmation (D4, D20, amendment)

- Tier 2 = a NIN whose looked-up name matches the bank name (D3), **and** a BVN that `confirmId` confirms belongs to
  that NIN's person, **and** person screening `clear`. Full BVN lookup is no longer sold to new API customers, so the
  NIN supplies the name and date of birth and Validate BVN only confirms them.
- The verdict is ours (`confirmVerdict`): `match` needs both names matched with confidence at least
  `risk_settings.bvnMinConfidence` (90) and the date of birth matched. `no_match` is clearly another person (neither
  name and a differing date of birth). Anything else is `partial`: **a partial match goes to review (an `id_review`
  case), never to a refusal**, so spelling alone never fails anyone.
- The two checks are one try: the BVN row carries its NIN row's id in `pair_check_id`. Ops decides a pair once, from
  either row (`kyc:decide`), and one decision settles both rows and every open case of the pair.
- `feature_flags.tier2RequiresBvn` (default true) switches the BVN step off; then a NIN alone is enough. **Turning it
  on lowers nobody**: a Tier 2 user with one ID keeps Tier 2, is asked for the other only on Settings › Verify and the
  recovery check-up (never in a money flow), and waits for it before Tier 3.
- **A final BVN answer** (`no_match`, or not found) skips person screening, stays a counted try and opens no case.
  The `no_match` copy points to support instead of inviting another try (R1, R5).
- **Tier 3** = Tier 2 with every Tier 2 ID the flag asks for on file (`tier2IdsComplete`), an approved document whose
  name matches the bank name, and an address. A Tier 3 document approved while a required ID is missing is recorded
  as approved and the tier waits at 2; adding the ID raises it to 3, because `tierFor` reads
  `hasApprovedTier3Document` (R3). The tier is always computed by `tierFor`, never written at a call site.
- **Validate BVN (Task 15):** only an answered 4xx with a JSON body, other than 401, 402, 403, 408, 424 and 429, is
  `NOT_FOUND` and a counted try. Everything else (those six, a 4xx with a non-JSON body, any 5xx, a timeout, a 200
  of any unrecognised shape) is `unknown`: none of it says anything about the number, so none may spend a try.
- Accepted risk (F3): Tier 2 binds identity by name match, not by possession. An impersonator who knows someone's NIN
  and BVN can hold Tier 2 until a dispute; `ops id:release` settles it. Binding Tier 2 to possession (an OTP to the
  BVN phone, or a selfie match) is a V2 requirement after Phase 5.

### Lookups cost money, so they are limited (the D6 rework)

- **Tries:** 3 Tier 2 tries a day per user, counted as `identity_checks` rows of purpose `tier2`, kind `nin` or `bvn`,
  with `pair_check_id IS NULL`, since the Lagos day start. A Tier 2 BVN row always carries its NIN's id, so a try
  counts once. An `unknown` answer writes no row, so it spends no try by construction. Recovery rows never count
  here (a stranger could otherwise burn a user's verification tries through recovery), and recovery has its own
  limits, below.
- **Call budget:** every paid ID call, answered or not, spends one of `ID_CALLS_PER_DAY = 10` in the `kyc:calls:{user}`
  bucket (a rolling 24 h, never refunded), before the call. It bounds the calls of tries that end `unknown` and write
  no row. Its refusal has its own copy, because no try may have been used: "You've reached the most checks we can run
  for you in a day. Try again in 24 hours. …".
- **In-flight guard:** `kyc:lookup:{user}`, one per `LOOKUP_GUARD_MS = 60 s`, longer than a try's three 10 s
  deadlines plus database time, so the row count holds under concurrent tries.
- **A held number that differs** (the user already holds another verified number of that kind) is checked after the
  guard and the cap, and counted (R4), so it cannot be used to probe for free.
- Per IP: 20 an hour across the verify routes and the recovery identity and document routes (`route:kyc:ip:{ip}`).
  Documents: 3 a day per user, and a 30 s guard.

### Recovery: silent account resolution (D10, D11)

- An unauthenticated attempt lives in an httpOnly cookie `settle_recovery` (an opaque token, stored as its sha256),
  for `recoveryAttemptSeconds` (30 minutes). Steps: the bank account, then an identity proof, then a new contact and
  its code.
- **The bank step never says whether the account is on Settle.** It resolves the account's owner silently (exactly
  one user holding it verified), else no user, and answers the same either way. Every failed identity try answers the
  same `RECOVERY_NO_MATCH` copy, null user and real user alike; an attempt dies after 3 failed tries.
- **Either ID the user holds** proves identity, compared by blind index with the stored number (`idNumberMatches`),
  with no provider call; a BVN try never calls the provider for anyone. **The NIN lookup and name path is only for a
  user with no stored ID**: the looked-up name must match the step-1 account, which must be verified and theirs. A NIN
  try always looks the number up first, for every attempt, so an outage answers alike whether or not the account
  exists (R10). Recovery never raises a tier and never stores or claims a number.
- **Every recovery limit is keyed on the step-1 bank account**, `recovery_attempts.bank_key` (its bank code and blind
  index, migration 0030): the try cap (`recovery:tries`), the call budget (`recovery:calls`), the 60 s guard
  (`recovery:lookup`), the document cap and guard (`recovery:documents`, `recovery:document`). The key is identical
  for an attempt that resolved a user and one that did not, and recovery never reads a user-level counter: a per-user
  key cannot be mirrored by a null attempt, so any per-user limit would be an oracle. This supersedes D6's per-user
  wording for recovery. **Accepted cost:** someone who knows an account number can spend its 3 tries for the day and
  block the owner's recovery until tomorrow; ops can clear them (`ops recovery:reset-bank`). A user with two bank
  accounts gets two sets of tries.
- **A try refused by the guard, the try cap or the call budget is a counted failed try** with the no-match answer and
  no call (Task 8), so a refusal looks exactly like a wrong number.
- **Recovery by a photo of an ID is offered only when the provider reports the name a document shows**
  (`KycManifest.documentNames`, `recoveryPhotoOffered`). That name would be matched against the step-1 account's name
  only. The current vendor's document check gives no reliable name (staging check S11b), so its manifest says
  `documentNames: false`: the photo route is switched off. `POST /v1/recovery/document` answers
  VERIFICATION_UNAVAILABLE (`detail.kind` "document"), start and `GET /v1/recovery` answer `photo: false` so the page
  hides the option, and the no-match copy names no photo. Without the name, every recovery document would reach a
  person with nothing to compare (we keep no image), and a valid document with a matching selfie says nothing about
  whose account it is. A recovery document left over from before is decided with `ops kyc:decide`, which prints the
  vendor's verdict, the verified name, the attempt's masked bank account and the contacts to call, audits that read
  and needs `--yes` to approve; the runbook requires calling the old contacts first.
- **Future work, gated on staging S11b:** restore the name match. `submitDocument` returns the name the analysis
  read, synchronously; `recoveryDocument` (and `submitTier3`) match it at submit time against the step-1 account's
  name and store only the verdict (`name_match` or `name_mismatch`) beside an HMAC-authenticated `providerRef`; the
  manifest then says `documentNames: true`.
- A document on an attempt with no user, or on an account that is not one verified account of that user, is rejected
  by the poll and never completes.

### Completing recovery, and the holds (D12)

Completion is one transaction under the user-row lock: a `contact_changes` row (old contacts as a sealed snapshot,
the new contact sealed and by blind index, the not-me token's hash, `hold_until`), the contact of that kind replaced,
`money_out_locked_until` extended to now + `recoveryHoldSeconds` (24 h), every session revoked after the change, and
`contact_changed` to each old contact and `recovery_complete` to the new one. The immediate route signs the person in
on a fresh session; the document route completes in the worker once the document is approved.

`finishRecovery` holds an attempt that proved identity at `awaiting_review`, changing nothing, while:

1. the account is frozen (`recovery.held_frozen`);
2. another attempt's live change is still within its 24 h hold (`recovery.held_recent_change`): one recovery change
   per hold period, so the owner's not-me link stays the latest;
3. "It wasn't me" was pressed within `notMeTokenTtlSeconds` (30 days) (`recovery.held_after_not_me`), unless ops
   released this attempt (`released_at`). Within the 7-day bound below, such an attempt completes by itself only if
   the 30 days after the press end within its 7 days.

Supporting rules:

- A not-me press ends (moves to `dead`) every recovery of the user still under way.
- `ops unfreeze` ends the user's attempts held at `awaiting_review`: one held while frozen is most likely the attacker
  the freeze stopped. Each attempt named by `--release-recovery <attemptId>` (repeatable; an id that is not a held
  attempt of that user is refused) is instead left for the sweep with its `released_at` set, which lifts only the
  post-press hold. There is no release-all. `ops recovery:release <attemptId>` releases one attempt the same way
  without a freeze (a real owner who lost their contacts again within the 30 days).
- `ops unfreeze` is gated by the clean-account chain check below.
- `released_at` has no grant for the app role: only the owner connection (the ops CLI) sets it, so the app can never
  release an attempt itself.
- `ops kyc:decide` only settles a check. The worker's sweep completes recoveries (every pass, oldest first, a frozen
  user's last), with the one validated not-me secret, so ops never holds that secret. An attempt waiting more than 7
  days is moved to `dead`. The sweep does not read an attempt held for a time (`recent_change`, `after_not_me`) until
  its hold ends or it passes the 7 days, so held attempts never fill a pass; one whose completion threw is left out
  for 15 minutes (`sweep_after`, migration 0032), so it never holds a slot for good.

### Unfreezing: the clean-account chain check

A change's snapshot holds every contact the account had at that moment, so an attacker contact installed by change A
rides along in the snapshot of every later change B, and a press restores a snapshot only when its change is the
latest live one (an older change's press restores nothing). Presses therefore clean the account only when they undo
the changes newest first. `ops unfreeze` builds the chain (`notMeChain`) from every press since the user's last
unfreeze and every open `not_me` case (`ops case:close` refuses those, so closing one never disarms the gate), adding
until nothing joins every change made within a change's own window of one already in it, both ways (the window is
`max(notMeTokenTtlSeconds now, that change's link lifetime)`, so lowering the setting never shrinks it), and, by
provenance, every older live change whose new contact is in the earliest change's snapshot, whatever its age (a
time window alone misses an attacker contact older than one TTL that rides into that snapshot). `--yes` refuses, with no override, while (a) a change in the chain is still live (the owner
presses those links newest first if they all still work; else the founder decides) or (b) a change was pressed out
of order, a newer change being live (or undone at or after it) at its press (only the founder decides). Ops calls the
earliest change's snapshot, which the dry run prints masked and which the account's contacts equal once the check
passes, never the account's current contacts.

### "It wasn't me" (D13)

- The link carries `token = base64url(HMAC-SHA256(NOT_ME_TOKEN_SECRET, contact_change_id))`. It is derived, never
  stored: the change row keeps its sha256 and the outbox only the change id, so no raw token sits in a table.
- It lasts `notMeTokenTtlSeconds` (30 days, bounds 1 h to 90 days), because the old owner may notice weeks later; it
  is single-use and idempotent. Pressing it restores the snapshot contacts (only when the pressed change is the
  latest), revokes every session, freezes the account, opens a `not_me` case and tells the pressed change's old
  contacts. It answers `{ frozen: true }` and nothing else.
- Without `NOT_ME_TOKEN_SECRET` recovery is off (`RECOVERY_OFF`); freezing always works.
- The api hashes the token and the worker builds the link, so both must hold the same secret. At boot each stores or
  compares an HMAC fingerprint of it (`secret_fingerprints`, migration 0033, app role SELECT and INSERT only) and
  refuses to start on a mismatch, naming only the variable (final fix wave M4). A rotation is an owner step.
- A frozen account still receives, signs in and reads. Only the ops CLI, connecting as the table owner, clears
  `frozen_at` or shortens a money-out lock: a trigger (`users_money_out_guard`) refuses the app role.
  Migration 0034 extends this: `ops_audit` refuses an `unfreeze%` row from any role but the owner, and
  `recovery_attempts.released_at` is set once, by the owner only (an app insert that carries it is refused too).

### Cookie and proxy

- The recovery cookie's path is the browser-facing one, `${PUBLIC_API_PREFIX}/recovery` (default `/api/v1/recovery`):
  the proxy strips `/api`, so a cookie scoped to the app's own `/v1/recovery` would never come back.
- The proxy allows a 16 MB body only on the two document routes (`/api/v1/verify/document`,
  `/api/v1/recovery/document`); everything else keeps 1 MB. The api's own upload limit (3 x 5 MiB + 64 KiB) must stay
  at or below it.

### `ops_audit` is append-only by trigger

Every ops command that changes something writes one `ops_audit` row (actor `ops-cli:{OS user}`, action, subject id,
note) in the same transaction. The ops tool connects as the owner, which grants do not bind, so triggers raise on
`UPDATE`, `DELETE` and `TRUNCATE` for everyone. A note may name things by id and never carries an ID, account or
phone number, a date or an email address (the CLI refuses it).

- Reads are not audited (`ops cases`), except a read that decrypts personal data: `ops recovery:held` (action
  `recovery:held`, subject the user id when one is named, else `list`) and `ops unfreeze`'s chain read, in the dry run
  and on a refused `--yes` (`unfreeze:read-contacts`, subject the user, in its own transaction on a refusal).
- `subject_id` holds a case, check, user or recovery attempt id, or, for `recovery:reset-bank`, a bank account's key
  (bank code and blind index, never the number). That index stays for ever in an append-only table; `bank_accounts`
  keeps the same index, so it adds no exposure. Migration 0027's column comment ("a case, check or user id") predates
  this and is not edited (an applied migration).

### `ops id:release` frees the whole pair by default (R9)

A proven ID_IN_USE dispute (someone verified another person's number) is settled by `ops id:release`, which deletes
the holder's verified NIN and BVN, clears the matching numbers, puts them back to Tier 1, freezes them and audits it.
With no `--kind` it frees both IDs, because an impersonator who used a stolen NIN usually used the BVN with it.

### Address screening over our own SDN copy (D2, D19, amendment)

- **Why not a vendor:** the free Chainalysis sanctions API is gone (sign-up leads to a paid product, the endpoint
  answers 403), and its on-chain list has been frozen since 2026-03-18 and misses 45 of 127 current OFAC EVM
  addresses. The US Treasury's SDN file is free, keyless, public domain and covers EVM, Tron and Solana.
- **Why XML and not CSV:** the CSV export truncates entries; `SDN.XML` carries every "Digital Currency Address" id.
  `packages/adapter-ofac` stream-parses it with no XML dependency.
- The worker refreshes the copy hourly into `sanctioned_addresses` and `sanctions_list_state`. `screenAddress`
  answers `blocked` when listed, `clear` when not, and **`unknown` (fail closed) when the list is empty or was last
  confirmed against the source more than 48 h ago**. Withdrawals then answer `SCREENING_UNAVAILABLE`, nothing moves,
  and receiving is unaffected.
- **Guards** (R8), against the stored list, all in config: a new list is refused below
  `risk_settings.sanctionsMinAddresses` (1,000) **unique normalised addresses** (not raw entries: the 12/07/2026 file
  had 1,082 entries and 1,065 unique addresses, 127 in the EVM family), or when it drops more than
  `sanctionsMaxDropPct` (20) in total, **or the same in the EVM family**, or has no EVM address at all (first load
  included). A refused list keeps the stored one and raises the "sanctions list refused" alert.
- **Database clock only** (R7): freshness (`checked_at`, the age) is measured with the database's `now()`, never the
  process clock, and the refresh holds a transaction-level advisory lock (`SANCTIONS_REFRESH_LOCK_ID`), so two workers
  never replace at once and each guard judges the list it would replace.
- **Normalising** (R8): any 40-hex-digit EVM address, with or without `0x`, is stored as `0x` plus lowercase, and an
  address listed under one EVM symbol is blocked on every EVM chain. Other families are stored exactly as listed.
- **Known limit (R8):** OFAC lists Solana owner wallets. A Solana associated token account derived from a listed owner
  is a different address and would screen `clear`. This cannot happen today, because withdrawals screen Base
  addresses only. **Any future Solana withdrawal must resolve a token account to its owner before screening.**
- This list, not a vendor key, is what unblocks Phase 4 crypto withdrawals in production (D19).

### Spec amendment: `identityVerified` on the public profile (D18)

`GET /public/:username` adds `identityVerified` (tier ≥ 2), and the pay page shows "Identity verified". It is a
boolean only, **never the tier**, and not hideable, like the verified-bank flag. This extends the field list of spec
§9's `public_profile` projection (pre-flight C22).

### No ID up to Tier 1 (D20)

Tier 1 is sign-up with the bank-name check and nothing else. Identity is asked for only when a money-out is refused
for a limit a higher tier would allow, or a Tier 2-only feature is opened; never at sign-up, as a banner or on any
receive path. Receiving is never blocked, held or delayed: above a tier's `inDailyUsd` it only opens a
`receive_over_threshold` case.

## Consequences

- A vendor outage turns the worker's `kyc` loop red after about 3 minutes (three 60 s poll intervals plus the 30 s
  handler deadline; the Phase 4 poll contract, by design) and pauses
  verification and NIN recovery; nothing about money changes. Users retry.
- A broken sanctions refresh turns the worker's `sanctions` loop red after about 3 h, and pauses withdrawals to new
  or saved addresses 48 h after the last confirmation, by design.
- Partial BVN matches, person-screen hits and stale documents are decided by a person through the ops CLI until the
  Phase 6 console. `case:close` never applies a check: a pending check whose stale case was closed that way blocks the
  user with no further alert.
- A real owner can be blocked for a day by someone spending their bank account's recovery tries, or for 30 days after
  a not-me press; both need ops (`recovery:reset-bank`, `recovery:release`).
