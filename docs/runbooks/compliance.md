# Runbook: compliance (identity checks, cases, freezes, recovery, sanctions list)

Design and the reasons behind each rule: ADR 0013 (and ADR 0014 for the console). **Use the admin console first**
(`https://{admin host}/admin`, [admin.md](admin.md)): its **Compliance cases** screen decides checks, closes cases,
unfreezes, releases a held recovery from an open `not_me` case and confirms contacts, each with a reason, a passkey check and an audit row, and
the user screen freezes and unfreezes. The ops CLI below does the same through the same application code and stays
the fallback (the console is down, or a command the console does not have: `id:release`, `recovery:reset-bank`). Run SQL as the owner (`psql "$DATABASE_URL"` from the box, owner
env file), as in `payouts.md`. Never paste an ID number, a bank account number, a contact, a name, a date of birth,
a token or an image into a ticket, a chat or an ops note: name things by id (case, check, attempt or user id).

## 1. The ops CLI (the fallback)

Every command below needs the **owner** `DATABASE_URL`, as `config:set` does: only the table owner or the console's
admin role may clear a freeze, lower a tier, delete a verified ID or release a recovery (the app role is refused by
grants and triggers).
`recovery:reset-bank` is the exception: the database does not refuse it on the app URL (the app role may delete
`rate_events` and insert into `ops_audit`), so use the owner URL for it by convention, like the rest.
The commands marked **PII** also need `SETTLE_ENV`, `PII_KEYS` and `PII_KEY_CURRENT` from the environment's app env
file, because they open or index sealed data; set them for that one command only.

Rules shared by every command:

- `--note <text>` is required on every command that changes something. It is the reason, written to `ops_audit`. It
  may name things by id; the CLI refuses a note carrying an ID, account or phone number, a date or an email address.
- A command that cannot be undone by running another prints `database: host/db` and refuses until you add `--yes`.
  Check the database it names first.
- Each change writes one `ops_audit` row (actor `ops-cli:{your OS user}`, action, subject id, note) in the same
  transaction; so does a read that decrypts personal data (`recovery:held`, the `unfreeze` dry run). `ops_audit` is
  append-only for everyone, the owner included (triggers).
- Errors print a database error code or class only, never a message (it could carry the connection URL).

| Command | Changes | `ops_audit` action | PII |
|---|---|---|---|
| `pnpm ops:cases [--open]` | nothing | none | no |
| `pnpm ops:case:close <caseId> --note <text>` | closes one case; refuses a `not_me` case (`ops unfreeze` closes it) | `case:close` (subject: the case) | no |
| `pnpm ops:kyc:decide <checkId> approve\|reject --note <text> [--yes]` | decides a check (section 3); approving a document needs `--yes` | `kyc:decide:approve`, `kyc:decide:reject`, or `kyc:decide:approve:{outcome}` when the outcome differs (`id_in_use`, `id_mismatch`, `mismatch`, `rejected_no_target`) (subject: the check, the NIN row for a pair); for a document also `kyc:decide:read` (subject: the check), for the lines it prints | yes |
| `pnpm ops:unfreeze <username> --note <text> [--release-recovery <attemptId>]... --yes` | clears the freeze (section 5) | `unfreeze` (subject: the user), plus `unfreeze:release-recovery` per released attempt (subject: the attempt); the dry run (no `--yes`) audits `unfreeze:read-contacts` (subject: the user) | yes |
| `pnpm ops:confirm-contacts <username> (--snapshot <changeId> \| --current) --note <text> [--yes]` | founder only: keeps one snapshot (or the current contacts), revokes sessions, undoes the chain's live changes, ends held recoveries and unfreezes (section 5) | `contacts:confirm` then `unfreeze` (subject: the user); the dry run audits its reads | yes |
| `pnpm ops:id:release <username> [--kind bvn\|nin] --note <text> --yes` | frees verified IDs (section 7) | `id:release:nin`, `id:release:bvn` or `id:release:nin+bvn` (subject: the user) | no |
| `pnpm ops:recovery:held [<username>] [--note <text>]` | nothing | `recovery:held` (subject: the user, or `list`) | yes |
| `pnpm ops:recovery:release <attemptId> --note <text> --yes` | releases one held recovery (section 6) | `recovery:release` (subject: the attempt) | yes |
| `pnpm ops:recovery:reset-bank <bankCode> <accountNumber> --note <text> --yes` | clears a bank account's recovery limits (section 6) | `recovery:reset-bank` (subject: the account's key, bank code and blind index; never the number) | yes |

Read the audit trail:

```sql
select at, actor, action, subject_id, note from ops_audit order by at desc limit 50;
```

## 2. Cases: read and close

A case opens with the alert `compliance.case_opened` (error level, case id and kind only). **Console:** the
**Compliance cases** screen lists them (open first); open one for its check, its user and the actions your role may
take (deciding, closing and unfreezing need Operations or Owner; confirming contacts needs an Owner). **CLI fallback:**

```sh
pnpm ops:cases --open     # one line each: id, kind, status, user, subject, opened
```

| Kind | Subject | Opened when | What you do |
|---|---|---|---|
| `person_screen` | the NIN check id | person screening answered `review` or `blocked` | Decide the check with `kyc:decide` (section 3). |
| `id_review` | the NIN check id | the BVN confirmed only partly, or below `bvnMinConfidence` | Decide the check with `kyc:decide` (section 3). |
| `document_review` | the document check id | the vendor answered `review`, or the check was still pending after 72 h | Decide the check with `kyc:decide` (section 3). |
| `receive_over_threshold` | the Lagos day | the user's received total for the day first passed their tier's `inDailyUsd` | Look at that day's deposits; close it with a note (below). Nothing was held. |
| `not_me` | the contact change id | someone pressed "It wasn't me" | Section 5. Only an unfreeze (console **Unfreeze**, or `ops unfreeze`) or confirming contacts closes it: closing it by hand is refused. |

Read a check and its pair (never the number):

```sql
select id, user_id, purpose, kind, status, confirm_verdict, pair_check_id, created_at, decided_at
from identity_checks where id = '<check id>' or pair_check_id = '<check id>';
```

**Decide checks (console **Approve**/**Reject**, or `kyc:decide`), never close their case by hand.** The console
refuses **Close case** on the three review kinds. `case:close` only closes the case: it never applies or
refuses the check. A pending check whose stale case was closed with `case:close` stays pending: it keeps refusing the
user's next document (`VERIFICATION_IN_REVIEW`), and since its case already exists no new case and no further alert
ever opens. Close by hand only a `receive_over_threshold` case: console **Close case** with the reason, or

```sh
pnpm ops:case:close <caseId> --note "salary deposits, checked against receipts"
```

## 3. Deciding a check: console **Approve**/**Reject**, or `kyc:decide`

**Console:** open the case on **Compliance cases**; the drawer shows what the CLI prints below (masked), and
**Approve** or **Reject** decides it with your reason, through the same `settleCheck`. The rules in this section apply
to both. **CLI fallback:**

```sh
pnpm ops:kyc:decide <checkId> approve --note "<why, by id>"
pnpm ops:kyc:decide <checkId> reject --note "<why, by id>"
```

It runs the application's own `settleCheck`, the same code as an automatic decision. It is safe to run again (a
decision already made answers the same and writes nothing; the other decision is refused as `CONFLICT`). A failure
part-way says so: run the same command again to finish it.

- **A document** (`pending` or `review`): approve has the same effect as an automatic approval (Tier 3, or a
  recovery's identity proved). Approving a recovery document only records the pass: the worker's sweep completes the
  recovery within a minute. A recovery document with no attempt, no user or no verified account is rejected instead.
  Before it decides a document, the command prints what there is to go on, masked, and audits that read
  (`kyc:decide:read`). **Approving a document needs `--yes`**: run it without `--yes` first, read the lines, then
  decide. Reject needs no `--yes`.
  ```sh
  pnpm ops:kyc:decide <checkId> approve --note "case <case id>"
  # document <check id> for tier3|recovery: review; vendor verdict approved|review|rejected|none
  # verified name: <the names on the user's verified bank accounts>
  # recovery <attempt id> at awaiting_review via document; bank 058 ···6789 (<account name>)   (recovery only)
  # call the account's contacts before approving: email a···@example.com, phone ···1111         (recovery only)
  ```
  We keep no image and the vendor's document check gives us no name, so the vendor's verdict is the only evidence:
  `approved` means a valid document whose face matches the selfie, and nothing more. It does not say whose document
  it is.
  - **Tier 3 document: the criterion.** Approve only when the vendor verdict is `approved` and the account already
    holds Tier 2 (its NIN's name matched the verified name printed). Reject anything else (`review`, `rejected`,
    `none`): the user can send new photos. The account is the user's own, signed in, and Tier 3 stays behind the
    `tier3Enabled` flag.
  - **Recovery document: call the old contacts first.** With today's vendor the recovery photo route is switched off
    (the vendor's document check reads no name, so the step-1 account match cannot run; staging check S11b), so a
    recovery document case should not arise. If one is left over from before: an `approved` verdict proves only that
    someone holds a valid ID with their own face. **Never approve a recovery document on the verdict alone.** First
    call one of the contacts printed (the account's contacts now, the ones the recovery would replace), as
    `recovery:release` requires, and approve only when that person confirms they are recovering their own account.
    If no one answers or they did not ask, reject.
- **A person-screen hit** (`screen_review`): approve when the user is not the listed person (a namesake: different
  date of birth or other details); it applies Tier 2 in the same command.
- **`id_review` cases** (a NIN and BVN pair): run `kyc:decide <NIN or BVN check id> approve|reject --note`. Either row
  names the try. Before it acts it prints `pair <NIN check id>: BVN <verdict>; open cases: <kinds>`. One decision
  settles both rows and every open case of the pair (`id_review` and `person_screen`). Approve when the BVN plainly
  belongs to the NIN's person (spelling, a missing middle name, a married name); reject when it does not. Approve
  claims both numbers, stores them and applies Tier 2; if either number is now verified on another account the
  answer is `ID_IN_USE`, the try is closed as a mismatch, and the user is told.
- Reject sends the user the refusal email for a tier check. Rejecting a recovery document (by the vendor or by you)
  ends its attempt (`dead`) in the same transaction and sends nothing: the person's page shows the attempt ended, and
  they start again.

## 4. The BVN requirement

`feature_flags.tier2RequiresBvn` (default `true`) asks for a BVN next to the NIN for Tier 2. Change it with
`config:set` (read the current flags first: every key is required, see `payouts.md` section 4):

```sh
pnpm config:show        # copy the current feature_flags value into flags.json; change only tier2RequiresBvn
pnpm config:set feature_flags flags.json --actor "<your name>" --reason "<why>"
```

**Flipping it lowers no one.** A Tier 2 user who verified only a NIN keeps Tier 2 when it is turned on; the missing
BVN is asked for only on Settings › Verify and the recovery check-up, never in a money flow. A Tier 3 document
approved while the BVN is missing leaves the user at Tier 2 until they add it; then they reach Tier 3 with no new
document.

## 5. "It wasn't me" and unfreezing

A press restores the account's old contacts (only when the pressed change is the latest live one: an older change's
link restores nothing), signs out every session, freezes the account (`frozen_at`), opens a `not_me` case (its
subject is the pressed change) and tells the pressed change's old contacts. While frozen nothing can leave (cash-out,
send, withdraw, and payouts or sends already reserved wait); receiving, signing in and reading still work. **Only the
console (admin-api's own database role) or the ops CLI connecting as the owner can clear `frozen_at` or shorten a
money-out lock; the app role cannot** (`users_money_out_guard`). Both run the same chain check.

Before any unfreeze:

1. **Run the chain check: it is the gate, and it says who to call.** Console: open the `not_me` case; the drawer shows
   the chain, the verdict, who to call and the held recoveries (reading it is audited), and **Unfreeze** stays off
   until the verdict is `clean`. CLI fallback, the dry run (no `--yes`; it needs the PII keys, section 1):
   ```sh
   pnpm ops:unfreeze <username> --note "before calling the owner, case <case id>"
   # change <id> made <time> undone <time>|live new email t···@new.example link used|works|expired
   # verdict: clean | refused (a): ... | refused (b): ...
   # call the contacts of the earliest change's snapshot: email a···@example.com, phone ···2222
   # held recovery <attempt id> since <time> via identity|document
   ```
   It builds the **chain** from every press since the user's last unfreeze (and every open `not_me` case's pressed
   change), adding until nothing new joins:
   - every recovery change of the user made within a change's own window of one already in it, both ways (the window
     is 30 days, `notMeTokenTtlSeconds`, or the longer link that change was given: lowering the setting never
     shrinks it);
   - every older change still live whose new contact is in the snapshot of the chain's earliest change, however old
     (that contact is on the account once the chain is undone). This also catches the owner's own old recovery whose
     contact is still on the account: the founder then decides.

   Each change's snapshot holds every contact the account had then, so an attacker contact from one change rides
   along in every later change's snapshot; presses clean the account only when they undo the changes newest first.
   The dry run audits its read (`unfreeze:read-contacts`), and so does a refused `--yes`. `--yes` refuses, with no
   override and nothing else written, unless the verdict is `clean`:
   - **refused (a)**: a change in the chain is still live, so its contact may be on the account. If every listed link
     still works, the owner presses those links, newest first (each is then the latest live change, and its press
     restores its own snapshot); run the check again. If any link expired: the founder confirms contacts (below).
   - **refused (b)**: a link was pressed out of order (a newer change was live at that press, so it restored
     nothing). No press can fix it: the founder confirms contacts (below).

   **Confirm contacts** is the founder's way out of a chain no press can clean, and replaces any hand-written SQL
   repair: never clear `frozen_at` or close a `not_me` case in `psql`. After calling the owner on the snapshot they
   keep, an Owner chooses either the old-contacts snapshot of one change in the chain or the current contacts. In one
   transaction it restores that snapshot, revokes every session, marks the chain's live changes undone, ends the held
   recoveries, clears the freeze, closes the `not_me` cases and audits `contacts:confirm` then `unfreeze` (presses
   before that row no longer seed the chain, so a later freeze is judged on its own). No contact is ever typed; a
   snapshot contact another user holds now refuses it, changing nothing.
   - Console (Owner only): the `not_me` case › **Confirm contacts**, pick the snapshot (or the current contacts),
     reason, passkey check.
   - CLI fallback (founder only, by this runbook): first the dry run, which prints the chain, the current contacts and
     each change's snapshot, masked; then the same with `--yes`:
     ```sh
     pnpm ops:confirm-contacts <username> --snapshot <change id> --note "owner confirmed on a call, case <case id>"
     pnpm ops:confirm-contacts <username> --snapshot <change id> --note "owner confirmed on a call, case <case id>" --yes
     pnpm ops:confirm-contacts <username> --current --note "<...>" --yes     # keep the account's contacts as they are
     ```
   Step 2 below (what was added since the earliest change) still applies before you confirm.

   **Call the contacts of the earliest change's snapshot**, as the dry run prints them, never the ones `select … from
   contacts` shows. The dry run masks them: once the verdict is `clean` the account's contacts are exactly that
   snapshot, so dial the account's contact of that kind that matches the masked line. On the call, read each masked
   contact back: the owner must confirm every one is theirs. As a second look, the api log line `recovery.not_me` of
   every `not_me` case's change (`changeId`) must show `restored` = `all`; anything else: escalate to the founder.
   **Never unfreeze on an inbound request alone** (an email or a call from a contact not on that snapshot): that is
   exactly what an attacker would send.
   If the dry run or `--yes` fails with `could not …` for one user while it works for others, a change of
   theirs may be sealed under a retired PII key: the check fails closed. Leave the account frozen and escalate to the
   founder.
2. **Review what was added since the earliest change in the chain**, and remove anything that is not the owner's. Key
   the window on the earliest change (the first `change` line of the dry run), not on the pressed or the latest one:
   ```sql
   select created_at from contact_changes where id = '<earliest change id>';
   select id, address, label, state, created_at from withdraw_addresses
     where user_id = '<user id>' and created_at >= '<earliest change created_at>';
   select id, bank_code, account_name, verified, created_at from bank_accounts
     where user_id = '<user id>' and created_at >= '<earliest change created_at>';
   ```
   Each hand edit goes in one `psql` transaction with its `ops_audit` row (actor `ops-psql:{your OS user}`):
   ```sql
   begin;
   -- a withdraw address that is not the owner's:
   update withdraw_addresses set state = 'removed', removed_at = now() where id = '<address id>' and user_id = '<user id>';
   insert into ops_audit (id, at, actor, action, subject_id, note)
     values (gen_random_uuid(), now(), 'ops-psql:<your OS user>', 'withdraw-address:remove', '<address id>', 'not the owner''s, case <case id>');
   -- a bank account that is not the owner's:
   delete from bank_accounts where id = '<bank account id>' and user_id = '<user id>';
   insert into ops_audit (id, at, actor, action, subject_id, note)
     values (gen_random_uuid(), now(), 'ops-psql:<your OS user>', 'bank-account:delete', '<bank account id>', 'not the owner''s, case <case id>');
   commit;
   ```
   Before `commit;`, check psql printed `UPDATE 1` (or `DELETE 1`) for each edit; anything else (`UPDATE 0`, a
   mistyped id): `rollback;`, so no audit row records a removal that never happened. If the database refuses the
   delete (a payout or a recovery references the bank account), `rollback;`, leave the
   account frozen and escalate to the founder.
3. **Decide each held recovery** the dry run listed. Release one only if the owner, on the call to a contact from
   step 1 (with a `clean` verdict), said they started it and its start time, route and masked new contact
   (console: the case's held recoveries; CLI: `pnpm ops:recovery:held <username>`) match what they said. Any doubt:
   release none. The rules of section 6 apply.
4. Unfreeze. Console: the `not_me` case › **Unfreeze**, with the reason. The console's Unfreeze releases no held
   recovery: it ends them all. To keep one the owner started, unfreeze with the CLI and `--release-recovery` instead
   (the console's **Release** refuses on a frozen account: "Release the recovery while unfreezing the account"):
   ```sh
   pnpm ops:unfreeze <username> --note "<what the owner confirmed, by id>" --yes
   pnpm ops:unfreeze <username> --note "<...>" --release-recovery <attempt id> --yes   # keep one the owner started
   ```
   It clears `frozen_at`, closes the user's open `not_me` cases and **ends (moves to `dead`) every recovery held at
   `awaiting_review`** except each named by `--release-recovery` (repeat it per attempt): one held while frozen is
   most likely the attacker the freeze stopped. A named attempt is left for the worker's sweep with its
   `released_at` set, which lifts the 30-day hold after the press for that attempt only. It refuses, changing nothing,
   an id that is not a held recovery of this user, and an account whose chain is not clean (step 1). An attempt already
   released (`recovery:release`) is skipped with a line. Audits `unfreeze`, plus `unfreeze:release-recovery` per
   released attempt.

After an unfreeze the money-out lock from the recovery (24 h after the contact change) still runs to its end.

## 6. Held recoveries

**Console:** a user's held recoveries show only inside an **open `not_me` case** on **Compliance cases** (masked;
opening the case is audited), each with a **Release** button (Operations and up, reason, passkey check) that runs the
same release as the CLI with the same refusals. On a frozen account it refuses ("Release the recovery while
unfreezing the account"): there a release happens only with `ops unfreeze --release-recovery` (section 5). A recovery
held after "It wasn't me" on an account already unfrozen has no open case, so the console does not list it: use
the CLI below for it.

A recovery that proved identity waits at `awaiting_review`, changing nothing, while one of these holds it:

- `frozen`: the account is frozen. Only an unfreeze decides (console or `ops unfreeze`, section 5).
- `recent_change`: another recovery changed a contact less than 24 h ago. It completes by itself when that hold ends.
- `after_not_me`: "It wasn't me" was pressed within the last 30 days (`notMeTokenTtlSeconds`). It completes by itself
  only if the 30 days after the press end within its 7 days; otherwise the sweep ends it at 7 days.

List them:

```sh
pnpm ops:recovery:held                       # every user's
pnpm ops:recovery:held <username> --note "the owner called, case <case id>"   # one user's
# attempt <id> user=<user id> since=<start> via=identity|document identity=proved|pending contact=···9999 hold=after_not_me
```

`identity=pending` means a document still waits for a decision (section 3). `hold=none` means the sweep completes it
once identity is proved. The listing is ops-only (no route answers it) and never prints a contact in full. It opens
the sealed new contacts, so each run is audited (`recovery:held`, subject the user or `list`; the note is optional).

### Release one attempt held after "It wasn't me"

The 30-day hold can catch a real owner who loses their contacts again. When the account is not frozen:

1. **Find who to call.** The account is no longer frozen, so it passed `ops unfreeze`, whose chain check is the gate:
   it covered every `not_me` case open then, not only the latest, and its dry run printed the earliest change's
   snapshot, the contacts the owner confirmed. Call one of those. Check first that nothing changed the contacts since
   that unfreeze, and that every `not_me` press logged `restored` = `all` (`recovery.not_me`):
   ```sql
   select max(at) from ops_audit where action = 'unfreeze' and subject_id = '<user id>';     -- the unfreeze
   select id, created_at, undone_at from contact_changes
     where user_id = '<user id>' and created_at >= '<that time>';                             -- must return nothing
   select subject_id, status from compliance_cases where user_id = '<user id>' and kind = 'not_me';  -- every case
   ```
   A change since the unfreeze, an open `not_me` case, or a `restored` other than `all`: do not release; escalate to
   the founder. Never pick who to call from `select … from contacts` alone.
2. **Confirm on that call** that the owner started this recovery: its start time, its route and the last digits of
   the new contact (`pnpm ops:recovery:held <username>`) must match what they say.
3. Release it (the CLI: the account is unfrozen, so its `not_me` case is closed and the console does not list it):
   ```sh
   pnpm ops:recovery:release <attemptId> --note "called the account's contact, the owner started it" --yes
   ```
   It sets that attempt's `released_at` (set once) and audits `recovery:release`; the next sweep (within a minute)
   completes it if nothing else holds it. It refuses, changing nothing, an attempt that is not at `awaiting_review`
   (dead, done or under way), one already released, one older than 7 days, one on a frozen account (use
   `ops unfreeze <username> --release-recovery <attemptId>`, section 5), and one not held after "It wasn't me".

**Stop rules for any release** (here or with `ops unfreeze --release-recovery`):

- Release only after confirming on a contact from the earliest change's snapshot (section 5 step 1), with a `clean`
  verdict (step 1 above for an account already unfrozen) and `restored` = `all` for every `not_me` case.
- Never release on an inbound request alone: an email, a chat or a call from a contact not on that snapshot.
- For `ops unfreeze --release-recovery`, the attempt's own masked new contact (`ops:recovery:held <username>`) is
  checked on the same call.
- If the owner cannot be reached on that snapshot's contacts, do not release: escalate to the founder, or let the
  attempt end (the sweep ends it at 7 days).
- Release only the attempt whose start time, route and masked contact match the call. Any doubt: release none.

### A real owner locked out for the day: `recovery:reset-bank`

Every recovery limit is keyed on the bank account given at step 1 (3 identity tries a day, the call budget, the
minute guard, 3 document sends a day). Someone who knows the account number can spend them and block the owner until
tomorrow. When the owner contacts support from a contact on the account and is plainly locked out:

```sh
pnpm ops:recovery:reset-bank <bankCode> <accountNumber> --note "the owner wrote from the account's email, locked out" --yes
```

It computes the account's key (bank code and blind index, with the same code the app uses), deletes those limit
events and audits `recovery:reset-bank` with the key (never the number). It refuses an account with nothing recorded.
The number goes on the command line only: never in the note, a ticket or chat, and clear it from your shell history.
An attempt that already died stays dead: the owner starts again.

## 7. ID disputes: `ops id:release`

When someone proves a NIN or BVN verified on another account is theirs (`ID_IN_USE`), check the proof with the
founder, then:

```sh
pnpm ops:id:release <username of the account holding it> --note "ID_IN_USE dispute, case <id>" --yes
```

By default it frees **both** of that user's IDs (an impersonator who used a stolen NIN usually used the BVN with it):
it deletes their verified NIN and BVN, clears the stored numbers, puts them back to Tier 1, freezes them and audits
`id:release:nin+bvn` (or the one kind held). Use `--kind bvn` or `--kind nin` only when the dispute is about one
number. The real owner can then verify. `ops unfreeze` also needs `--yes`.

## 8. When the KYC vendor is down

Do nothing: no money is affected, and users retry.

- Every check that gets no answer is `unknown`: nothing is recorded, no tier changes and no try is spent. Users see
  "We couldn't check right now" with their balance safe; a NIN recovery try answers the same for every account.
- **Worker `/healthz` turns red after about 3 minutes, by design** (the `kyc` loop: three 60 s polls plus the 30 s
  handler deadline). The document poll keeps the Phase 4 poll contract: a pass with an unanswered check is not clean
  and withholds its heartbeat. The api's `/readyz` does not depend on it, so nothing restarts.
- What to check: the worker log `kyc.poll` lines (check ids and outcomes only), and the vendor's status page. When
  the vendor answers again the next pass is clean and `/healthz` goes green. Checks pending more than 72 h open a
  `document_review` case (section 3).
- With no vendor configured (`PROVIDERS=real` before the Dojah keys are set), every check answers unknown for good:
  the verify page offers no ID kind, ID tries answer "We couldn't check right now", and no tier is ever raised. But
  no document check can be pending, so the `kyc` poll stays clean and worker `/healthz` stays **green**: a red `kyc`
  health check there means something else.

## 9. ID photos at the vendor

We never store ID or selfie images: the document routes pass them to the vendor (Dojah: document analysis and photo
ID verification) and drop them; they never reach our database, disk or logs. What we keep is the check row (status,
decision, our check id). So a person deciding a document sees no image: only what `kyc:decide` prints (section 3).

The vendor's public API documents no retention period and no deletion endpoint. **Before launch, get the retention
period and the deletion channel in writing from the vendor and record them here.** Until then, a deletion request (a
user's request, or ours when an account closes) goes to the vendor's support from the founder's account, naming only
the check id (`identity_checks.id`, also our reference to the vendor), the date and time of the check, and the
vendor's request id if the worker logged one. Never attach or quote the image, the number or the name. Record the
request and the answer in the ticket, by check id.

## 10. The sanctions list

Withdrawal addresses are screened against our own copy of OFAC's SDN list (`SDN.XML`), refreshed hourly by the
worker's `sanctions` loop.

**A stale `sanctions` loop on worker `/healthz`** (red after about 3 h: three hourly passes plus the 180 s pass
deadline) means the hourly refresh has failed. Read the state:

```sql
SELECT address_count, evm_count, publish_date, loaded_at, checked_at, now() - checked_at AS age FROM sanctions_list_state;
```

Then the worker log: `sanctions.fetch_unavailable` (the download failed; OFAC's server or our network),
`sanctions.lock_busy` (another worker held the refresh lock), `sanctions.list_refused` (below).

**48 h after `checked_at`, by the database clock, every withdrawal answers `SCREENING_UNAVAILABLE`, by design.** No
money moves, and receiving is unaffected. An empty list (before the first load) does the same. It clears on the next
clean pass.

**The alert "sanctions list refused"** means the new file was under `sanctionsMinAddresses` (1,000) unique addresses,
or dropped more than `sanctionsMaxDropPct` (20%) in total or in the EVM family, or lost every EVM address. The stored
list stays in use. Check OFAC's recent actions (Treasury's "Recent Actions" page) for a delisting.

- **A real delisting** that drops more than 20%: `config:set` `risk_settings.sanctionsMaxDropPct` high enough to
  accept it, wait for the next hourly pass (the `sanctions.loaded` log line), then set it back to 20.
- **A real delisting that takes the list under 1,000:** `config:set` `risk_settings.sanctionsMinAddresses` just below
  the new count, wait for the next pass, and leave it there. No release is needed.
- **Not a delisting** (a truncated or malformed file): leave the guards alone. The stored list is kept and the next
  passes retry; you have until 48 h after `checked_at` before withdrawals pause.

```sh
pnpm config:show        # copy the current risk_settings value into risk.json; change only the one key
pnpm config:set risk_settings risk.json --actor "<your name>" --reason "<why: the OFAC action>"
```

**Download size:** OFAC's list service sends no `Last-Modified` header, so every hourly pass downloads the whole file,
about 30 MB (about 22 GB a month). That is expected.

The alert "sanctions list has unrecognised entries" (once per publish date) means the file carried address ids the
parser could not read, or `0x` addresses outside the EVM format. The list was still loaded; report it so the parser
can be checked.

## 11. After each deploy: recovery and upload smoke checks

The recovery cookie and the document uploads depend on three things staying in step: `PUBLIC_API_PREFIX`, the Next
rewrite and Caddy's `handle_path /api/*` plus its upload matcher. The Caddy matcher has only been validated locally.
After each deploy, against the deployed origin (`https://<host>`):

1. **The recovery cookie comes back.** Start a recovery, then send the bank step with the cookie jar:
   ```sh
   H=https://<host>
   curl -s -c jar -X POST "$H/api/v1/recovery/start" -i | grep -i '^set-cookie'
   # expect: settle_recovery=...; Path=/api/v1/recovery; HttpOnly; Secure; SameSite=Strict
   curl -s -b jar -X POST "$H/api/v1/recovery/bank" -H 'content-type: application/json' \
     -d '{"bankCode":"<code>","accountNumber":"<a 10-digit account you own>"}'
   # expect: {"step":"identity"}. RECOVERY_EXPIRED means the cookie never came back: the path and the proxy disagree.
   # RECOVERY_OFF (from start or bank) means recovery is off: the recoveryEnabled flag is off or NOT_ME_TOKEN_SECRET
   # is unset. Not a path failure: check the flag and the api env file.
   rm jar
   ```
   It answers `{"step":"identity"}` whether or not the account is on Settle. The attempt expires on its own.
2. **An upload above 1 MB passes Caddy.** Send two 2 MB files (a 4 MB body) to a document route:
   ```sh
   head -c 2000000 /dev/zero > big.bin
   curl -s -o /dev/null -w '%{http_code}\n' -X POST "$H/api/v1/recovery/document" \
     -F front=@big.bin -F selfie=@big.bin
   rm big.bin
   ```
   The api reads the whole body, then refuses the zero-filled file as not a photo: **422** (`UPLOAD_INVALID`, a JSON
   `error` body) means Caddy let it through. (The photos are checked first, so this holds while the recovery photo
   route is switched off too.) **413 means Caddy's upload matcher is wrong**: fix `deploy/Caddyfile`
   before anyone tries Tier 3 or a document recovery. Nothing is ever sent to the vendor by this check.
