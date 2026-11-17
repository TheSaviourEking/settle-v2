# Settle V2 Phase 1: decisions and carry-over (from the execution ledger)

Every controller ruling and every deferred item from Phase 1. This is the input for the Phase 2 plan.

- Spec: docs/superpowers/specs/2026-11-16-settle-v2-build-design.md (reachable).
- Repo: /Users/dev/Workspace/settle-v2, branch p1-foundation. main = 9aa937b (docs only).
- Briefs: task-N-brief.md. Reports: task-N-report.md.

## Pre-flight scan

| Rows | Produces / consumes | Finding | Ruling |
|---|---|---|---|
| T1 self | git init + copy docs | Already done by the controller as workspace setup (commit 9aa937b) | T1 skips Step 1. *Why:* the repo had to exist to host the workspace. *If wrong:* none. |
| T4↔T5 | `Repos { ledger; outbox }` | T4 references `OutboxRepo` before T5 defines it | T4 defines `Repos` with `ledger` only, and T5 adds `outbox`. *Why:* the order requires it. *If wrong:* a trivial edit. |
| T4↔T6 | Fakes take a persistence `Db` | Does fakes→persistence violate the dependency rule? | Allowed. Infrastructure packages may import `@settle/persistence` types; only domain, application and ports are restricted. *If wrong:* move the Db-backed fakes into persistence. |
| T2 self | contracts "no dependencies" (spec) against zod and uuidv7 | Conflict | "No dependencies" means no workspace dependencies. External leaf libraries zod and uuidv7 are allowed. |
| T6↔T8 | `ProviderHint` "declared in ports" | Not in T6's list | T8 adds `ProviderHint` to `ports/src/providers.ts`. |
| T12 self | `REQUIRED_CONFIRMATIONS: Record<Chain, number>` | Only `base` is given | ethereum 12, bsc 15, solana 32 (unused in P1). *If wrong:* constants to change. |
| T13↔T16 | `/v1/_test/last-code` | T16 says "added to Task 13" | T13 implements it: test-only, reading the FakeNotifier records. |
| T13↔T18 | `GET /v1/public/intents/:id` | T18 says "add to Task 13" | T13 implements it, returning `{ status: "waiting" \| "received", receiptSerial? }` with no other fields. |
| T13 self | `/hooks/chain` secret | No env var named | Add `CHAIN_HOOK_SECRET` to env and `.env.example`. |
| T13↔T16 | `API_ORIGIN` env for web rewrites | Not in `.env.example` | T16 adds `API_ORIGIN=http://localhost:4000`. |
| T15 self | VM-evaluating the prototype's script section | The script touches the DOM | Extract only the `rng` … `markPaths` source by regex and evaluate it in `node:vm`. |
| T9↔T10 | users table | `users.username` NOT NULL; users are created only in T10 | Consistent. |
| T3↔T10↔T12 | holder key `holder:{p}:{id}:{ASSET}` | Consistent across tasks | — |
| T5↔T12↔T14 | `OutboxRepo.enqueue(availableAt)`, `claimBatch`, `fail` | Consistent | — |
| T6↔T7↔T12 | `ChainObserver.transfersInTx` / `transfersTo` | Consistent | — |
| Remaining tasks | self-consistency | No other conflicts found | — |

## Models
- Implementers: sonnet; opus for T4, T5, T12 (ledger and concurrency).
- Reviewers: sonnet; opus for T4, T5, T12.

## Progress
- T1 dispatched (base 9aa937b, implementer aa7adacbf253028ed, sonnet)
- Task 1: complete (commits 9aa937b..1e7762e, review clean, 7 Minor)
  - Ruling: Minor #1 (hand-maintained depcruise paths map, silent hole) and #4 (tests emitted to dist) are folded into the T2 dispatch: a wildcard `@settle/*` mapping, and excluding `*.test.ts` from the build. *Why:* both are cheap, and #1 could hide boundary violations. *If wrong:* small config churn.
  - Ruling: Minor #2 (rule coverage), #3, #5, #6 and #7 are parked for the final review.
- T2 dispatched (base 1e7762e, sonnet)
- Task 2: complete (commits 1e7762e..6c727b3, review clean, 5 Minor parked for the final review: an ngn() constructor, money edge-case tests, the rounding doc, the exclude pattern, and app path entries)
- T3 dispatched (base 6c727b3, sonnet)
- Task 3: review returned Needs fixes. Two Important findings: negative deposit accepted; ambiguous `:` keys. The fix loop has started.
  - Ruling: `txHash` is lowercased only for EVM chains; solana base58 is case-sensitive and stays as-is. *Why:* lowercasing would corrupt solana signatures. *If wrong:* a duplicate-credit key mismatch. This amends the Global Constraint "txHash lowercased".
  - Task 3: minor (deferred): duplicate-account postings accepted; draft not frozen; missing normalSide/userReserved/displayBalance tests.
- Task 3: fix round 1/5 (2 addressed, 0 open; commits 2380e98..c280c29)
- Task 3: complete (commits 6c727b3..c280c29, review clean)
  - Task 3: minor (deferred): normalizeTxHash treats non-solana as EVM, so use an exhaustive switch.
- T4 dispatched (base c280c29, opus)
- Task 4: review returned Needs fixes. Four Important findings: temp-table shadowing bypasses the balance check; app role escapes to superuser; idempotency replay with a different payload is silent; test DB names collide (plan-mandated naming). Fix round 1 sent to the implementer.
  - Ruling: #4 overrides the plan's DB naming with a package-name prefix, and the harness is exported via `@settle/persistence/testing`. *Why:* reliable parallel tests matter more than the plan's naming. *If wrong:* only the naming changes.
  - Ruling: the app connects as a LOGIN role `settle_app_login` IN ROLE settle_app, via `DATABASE_APP_URL`. *Why:* SET ROLE is escapable.
  - Task 4: minor (deferred): postings can be appended to a committed entry (pin with a `created_txid`); no CHECK on kind; zero-posting entries are not rejected in the DB; migrations tracked by name with no checksum; redundant REVOKE.
  - Ruling: test files (*.test.ts) in domain, application and ports are excluded from the purity rules (domain-is-pure, application-no-infra) so integration tests can use @settle/persistence/testing and @settle/fakes. *Why:* the plan's T9–T12 are integration tests. *If wrong:* tests move to a separate folder. Apply this in the T5 or T6 dispatch.
- Task 4: fix round 1/5 (4 addressed, 0 open; commits 4b4c989..06104e3)
- Task 4: complete (commits c280c29..06104e3, review clean)
  - Task 4: minor (deferred):
    - migrate-cli falls back to the known password `settle_app` when DATABASE_APP_PASSWORD is unset. Must fail fast in production (Phase 2).
    - The app shadow test uses a bare toThrow.
    - The npm_package_name fallback "default" can collide.
    - The login role's password is never rotated by the migrator.
- T5 dispatched (base 06104e3, opus)
- Task 5: review Approved, with 1 Important plan-mandated finding: dedupe vs. T12's re-enqueue would drop a deposit waiting for confirmations.
  - Ruling: add outbox `defer(db,id,delayMs)` in T5. In T12, `handleDepositHint` returns "pending" (and "unknown"/not_found-young), and the T14 worker calls `defer(id, 30_000)` instead of re-enqueuing. Remove the "re-enqueue" wording from the T12 dispatch. *Why:* option (a) keeps dedupe and doesn't race. *If wrong:* deposits stuck pending, which the T12/T14 tests catch.
  - Ruling: T14 uses a long lease (60s), with handler external calls under a 10s deadline, so leases outlast handlers. Lease-token fencing is deferred.
  - Task 5: minor (deferred): Drizzle index missing the partial WHERE; oldest-first test uses ±1–2s offsets (clock skew); depcruise gap for transitive test imports.
- Task 5: fix round 1/5 (2 addressed, 0 open; commits 535fd34..dfa0df9)
- Task 5: complete (commits 06104e3..dfa0df9, review clean)
  - Task 5: minor (deferred): the defer test has a thin 1.1s margin.
- T6 dispatched (base dfa0df9, sonnet)
  - Ruling: Postgres-backed fakes keep their own SQL (packages/fakes/sql), applied by `migrateFakes(ownerUrl)`, never in production migrations. Grants go to settle_app on schema `fake`.
- Task 6: review returned Needs fixes. Three Important findings: chain conformance is missing the unknown and null-asset cases; FakeChain has an emit/scan race; FakeWallet create isn't atomic. Fix round 1 sent.
  - Task 6: minor (deferred): wallet conformance doesn't check retry-safety or the unknown path; fake.kv is never pruned; the bank suite runs in both modes.
  - Task 6: minor (deferred): the tools depcruise test timed out at 5s under load (flake). Raise its timeout.
- Task 6: fix round 1/5 (3 addressed, 0 open; commits c79f22f..080cae9)
- Task 6: complete (commits dfa0df9..080cae9, review clean)
  - Task 6: minor (deferred): the lock needs a spare pool connection; consumeFailure isn't atomic; setHead can lower the head (test hook).
- T7 dispatched (base 080cae9, sonnet)
- T7 implemented (f08fd75). Review dispatched.
  - Ruling: the implementer reports flaky parallel test runs in tools, persistence and fakes. Insert a hardening step, T7b "reliable parallel test runs" (systematic debugging), after T7 review and before T8. *Why:* every later task adds DB tests, and CI must be trustworthy. *If wrong:* one extra step.
  - Task 7: minor (deferred): if a provider caps getLogs results, the scan stalls; a scan from block 0 is costly (the T12 cursor must start at the deploy block).
- Task 7: review returned Needs fixes. Two Important findings: scannedTo can pass the head; the reorg contract is undocumented. Fix round 1 sent.
  - Ruling (#2): callers handle overlap. T12 moves the cursor to scannedTo−REQUIRED_CONFIRMATIONS, and credits re-check confirmations via transfersInTx. T7 only documents the contract.
  - Task 7: minor (deferred):
    - tests for removed logs, 4-topic USDC logs, and disabled registry entries
    - no overall scan cap or deadline
    - strict per-log transactionHash check
    - RPC id check
    - topic padding check
- Task 7: fix round 1/5 (2 addressed, 0 open; commits f08fd75..b15dee6)
- Task 7: complete (commits 080cae9..b15dee6, review clean)
- T7b dispatched (base b15dee6, sonnet): reliable parallel test runs
- Task 7b: complete (commits b15dee6..3a65af1, review clean)
  - Task 7b: minor (deferred): lock comment says "cluster-wide"; small template-clone window; the 30s timeouts apply to whole packages; dev docs need a note to run `pnpm db:up` to recreate.
- T8 dispatched (base 3a65af1, sonnet)
- T8 implemented (9c282be). Review dispatched.
  - Ruling (T8 concern 1): plan conflict between "map BASE/ETHEREUM/BSC/SOLANA" and the wallet conformance rule that every address must be on a declared chain. The plan wins. `createAccount` returns all modelled chains' addresses, because they're needed when more chains are enabled (Phase 7). Amend the conformance rule to "declared receive chains are all present". Payer-facing filtering stays in T11 (manifest + TOKENS). Sent with the T8 fix round.
  - Ruling (T8 concern 3): balances skipping unmodelled chains is accepted for P1. Phase 6 reconciliation must cover every chain. Deferred.
- Task 8: review Approved (0 Important). A ruling round was sent covering the all-addresses ruling, plus Minors 1, 2, 3 and 5 bundled in as controller rulings (redirect: error, empty key, 401/403 mapping, strict hint).
  - Task 8: minor (deferred): make private_key required once the shape is confirmed; limiter wait sits outside the deadline; 429 on payout POSTs should become a retryable rejected (Phase 3); callback_url on wallet create (Phase 2).
- Task 8: ruling round 1/5 (5 addressed, 0 open; commits 9c282be..3949fbb)
- Task 8: complete (commits 3a65af1..3949fbb, review clean)
  - Note for T11: payer-facing addresses must be filtered by manifest.receive and TOKENS. createAccount now returns all chains.
- T9 dispatched (base 3949fbb, sonnet)
- Task 9: complete (commits 3949fbb..73d3df6, review clean, 7 Minor)
  - Ruling: fold into the T10 dispatch:
    - Minor #1, a concurrent correct-code test
    - Minor #5, column-level UPDATE grants on identity tables (in 0004)
  - Ruling: carry into the T13 dispatch:
    - Minor #3: reject an empty IP, normalise IPv4-mapped addresses, bucket IPv6 by /64.
    - Minor #7: sign-out revokes only the caller's own resolved session.
  - Task 9: minor (deferred): the contact-binding test is weak; no retention for rate_events or sign_in_codes (Phase 2 owner job); notifier payload contract.
- T10 dispatched (base 73d3df6, sonnet)
- T10 implemented (c926a02); review dispatched (opus).
  - Note: T10 wall time was about 5h. Something stalled (probably a test-DB lock or hook wait under parallel load), and hookTimeout was raised to 120s. Watch test duration in later tasks. If it recurs, run a T7c investigation.
- Task 10: review returned Needs fixes. Two Important findings: a needs_review write overwrites ready; bank lookup is reachable before the ticket check. Fix round 1 sent, with rulings folded in:
  - respect createAccountRetrySafe
  - a colliding address must throw (money-safety)
  - NUBAN format check
  - contact checked before username
  - title-case tests
  - Ruling for T14: the worker treats a thrown handler error as retryable via `fail()` with backoff, and dead-letters only at maxAttempts.
  - V2 requirement (deferred): the verified-bank badge doesn't prove ownership. Limit accounts per bank number, or add ownership proof (penny-drop), in Phase 5.
  - Task 10: minor (deferred): encrypt account_number at rest and mask it in logs (Phase 2).
- Task 10: fix round 1/5 (5 addressed, 0 open; commits c926a02..9802dc4)
- Task 10: complete (commits 73d3df6..9802dc4, review clean)
  - Task 10: minor (deferred): a wallet row with a non-ready status isn't repaired; a valid ticket can repeat bank calls (T13 per-IP limit on /signup); orphaned vault entry after an address-collision rollback.
- T11 dispatched (base 9802dc4, sonnet)
- Task 11: review returned Needs fixes. Important #1 (control/bidi/NUL characters in payer text) and #2 (plan-mandated: unlimited intents plus oldest-first matching enable planting). Fix round 1 sent.
  - Ruling #2: cap open intents at 20 per payee (advisory lock + count) and keep oldest-first matching; T13 adds a per-IP limit of 20/hour. Receipts label the payer name as "stated by the payer". *If wrong:* a busy payee hits the cap (raise it via config in Phase 3).
  - Task 11: minor (deferred):
    - status UPDATE allows any transition (add a guard)
    - no composite FK from intent to link and user
    - slug CHECK is wider than the alphabet
    - payable filter is chain-only
    - paid-link message wording
  - Flake note: signup.test failed at file level once while builds rewrote dist in parallel (T11 fix run). Check that the turbo test task depends on its own package's build output, not just ^build. Revisit in final review.
- Task 11: fix round 1/5 (2 addressed, 0 open; commits 21b58ca..99f3871)
- Task 11: complete (commits 9802dc4..99f3871, review clean)
  - Ruling: tab/newline/CR/FF/VT collapse to a space instead of being rejected. *Why:* harmless in single-line fields.
  - Task 11: minor (deferred): the "bob unaffected" assertion is weak; add \p{Cs} to the forbidden set; stale comment about U+0085.
- T12 dispatched (base 99f3871, opus)
- T12 implemented (95b6d3d). Review dispatched (opus).
  - Ruling (T12 concern 1, Important): outbox keys are split by source. Webhook hints use `hook:{chain}:{txHash}` and poller hints use `poll:{chain}:{txHash}`. A webhook hint for an unmined tx that times out to "ignored" can then never block the poller's hint once the tx is mined. Crediting stays idempotent via the deposits/ledger keys. Applied in the T12 fix round.
- Task 12: review returned Needs fixes. Three Important findings: the confirmation gate fails open on NaN; observer `rejected` times out to ignored; a reorged tx re-mined later is lost on the poll key. Fix round 1 sent.
  - Ruling: keys are `hook:{chain}:{txHash}` and `poll:{chain}:{txHash}:{blockNumber}`. Folded in: ascending pagination with `after`; skip intents whose link is closed or paid.
  - Task 12: minor (deferred):
    - firstSeenAt is the poll time, not the block time (needs blockTimestamp on ObservedTransfer)
    - new-address poller race
    - zero-value spam rows
    - receipt existence enforced only in code
    - Drizzle mirror drift
    - unused user_id index
- Task 12: fix rounds 1–2/5 (6 addressed, 0 open; commits 95b6d3d..fa35806)
- Task 12: complete (commits 99f3871..fa35806, review clean)
  - Task 12: minor (deferred): enqueueDepositHint accepts a caller-supplied firstSeenAt (T13 must pass the server clock); unsupported deposits are final; no sweeper for expired intents.
- T13 dispatched (base fa35806, sonnet)
- T13 implemented (492fb62). Review dispatched (opus). Controller rulings for the fix round:
  - My dispatch wording for ruling 8 was wrong. `GET /v1/public/intents/:id` must be public in all modes, not gated. Also add `GET /v1/public/:username/links/:slug` (amount, note, status, expiresAt only), which T18 needs.
  - Accept `x-settle-client: mobile` returning the token in the body.
  - Real-mode notifier and vault are Phase 2 (accepted).
  - With TRUST_PROXY, use the right-most x-forwarded-for entry (the one our proxy appended), not the left-most.
  - `/banks/resolve` requires a live signup ticket or a session. Otherwise it is a PII oracle for account names.
- Task 13: review returned Needs fixes. Three Important findings: provider message leak; gates fail open when NODE_ENV is unset; receipt enumeration. Fix round 1 sent with rulings A–D (public intent/link routes, hardened mobile token mode, right-most XFF, resolve gated by ticket or session plus a /banks cache). Minor 5 folded in.
  - Task 13: minor (deferred): store malformed authenticated chain hooks; Safari and Secure cookies on localhost (document it); TRUST_PROXY deploy note (Phase 2).
- Task 13: fix rounds 1–2/5 (all addressed, 0 open; commits 492fb62..a8b50ee)
- Task 13: complete (commits fa35806..a8b50ee, review clean)
  - Task 13: minor (deferred):
    - add a per-ticket resolve bucket
    - V2 requirement: provider ports reject only with scrubbed codes, or use cases remap them
    - ticket header overrides a valid session
    - no /banks cache TTL test
    - intent-status polling shares the 60/min bucket with link reads (T18 polls every 3s or slower)
    - PROVIDER_REJECTED is unmapped and returns 500
- T14 dispatched (base a8b50ee, sonnet)
- T14 implemented (5b21abe). Review dispatched. Ruling: the worker refusing PROVIDERS=real is accepted for P1. Real KeyVault and Notifier are Phase 2.
- Task 14: review returned Needs fixes. Important #1: lease expiry and timeout let a message run twice concurrently. Important #2: a hung poll blocks shutdown. Important #3 (plan-mandated): RED skipped.
  - Ruling #3: mutation evidence accepted.
  - Ruling: outbox fencing (leased_by in complete/fail/defer) is added now. This closes the Task 5 minor.
  - Folded in: a missing contact dead-letters; last_error stores the class name only; the log-field fix.
  - Task 14: minor (deferred): the signal path is untested; fake mode needs the owner DB URL.
- Task 14: fix round 1/5 (3 addressed, 0 open; commits 5b21abe..8316aad)
- Task 14: complete (commits a8b50ee..8316aad, review clean)
  - Task 14: minor (deferred):
    - the in-flight defer is unlogged, so a stuck handler is invisible
    - no leaseMs > handlerTimeoutMs check
    - inFlight is module-global
    - the poll timeout is shared with handlers
    - cross-process wallet.provision duplication risk stands (Phase 2, with a real provider)
- T15 dispatched (base 8316aad, sonnet)
- Task 15: review Approved with 1 Important finding (coin double bezel). Fix round 1 sent, with react moved to peerDependencies folded in.
  - Task 15: minor (deferred): fixed grain needs a comment; no Amount roll or reduced-motion DOM tests (T17 e2e covers reduced motion); chat-ground and bubble-out contrast is below 4.5 (a V2 requirement before chat screens).
  - Note: the prototype's extra spins on the last two odometer columns weren't ported. Check visually in T17.
- Task 15: fix round 1/5 (2 addressed, 0 open; commits 8813c9f..5a5e56f)
- Task 15: complete (commits 8316aad..5a5e56f, review clean)
- T16 dispatched (base 5a5e56f, sonnet)
  - Ruling: T16 sets up the Playwright harness: webServer starts migrate, api, worker and web with PROVIDERS=fake, ENABLE_TEST_ROUTES=true, NODE_ENV=development, and a dedicated e2e database `settle_e2e`. T19 reuses it.
- T16 implementer (ae81590191bbe446a) stopped by the controller: it kept re-sending its report from a background-work loop. Fix rounds will use a fresh implementer with the brief and report file.
- Task 16: complete (commits 5a5e56f..3b46da6, review clean, 6 Minor)
  - Ruling, carried into T17:
    - Minor 1: setup.mjs self-guard
    - Minor 2: server-side auth guard via Next middleware for app routes
    - Minor 3: CODE_INVALID copy becomes "That code isn't right. Try again."
    - Minor 5: dev badge check
    - e2e rate limits: run the e2e api with TRUST_PROXY=true and give each test context a unique x-forwarded-for, so real limits stay on
  - Task 16: minor (deferred): the Back link on the bank step restarts the email step; the welcome coin doesn't stroke-draw or drag (design polish, Phase 9).
- T17 dispatched (base 3b46da6, sonnet)
- Task 17: complete (commits 3b46da6..2c1abd9, review clean)
  - Ruling (from the ⚠️): add the app routes to the reserved usernames: home, links, send, cashout, settings, recover, activity, receipts, me, account, wallet, dashboard. Without them `settleme.cash/links` collides. Carried into T18.
  - Carried into T18: Minor 1 (retry the first load), Minor 2 (refetch /me when the profile is missing), Minor 3 (move useActivity and Arrive into the (app) layout).
  - Task 17: minor (deferred): .stl-btn-line belongs in @settle/ui; a middleware matcher drift test.
- T18 dispatched (base 2c1abd9, sonnet)
- T18 implemented (46525fd). Rulings sent before review:
  - Intents API takes `slug`, not `linkId` (no internal ids in public). This is cross-package: contracts, api, application.
  - Prefill via ?amount&note.
  - Late payment without a payer name: accepted.
  - TRUST_PROXY without XFF returns 400: accepted for P1.
- Task 18: review returned Needs fixes. Important: the sub-cent send amount can mismatch the intent. Spec ❌: no prefill on slug pages. Fix round 1 sent.
  - Ruling: whole cents end to end for intents and links (API rejects otherwise).
  - Folded in: path-segment validation, QR quiet zone 4, calm error mapping, OG emoji-safe truncation, IP-trust deploy note.
  - Task 18: minor (deferred): the disclosure doesn't animate (accepted); per-intent poll allowance under carrier-grade NAT (Phase 2).
  - Note for T19: the ADR stub was written to docs/v2/adr/0001-client-ip-trust.md. T19 must move it into docs/adr/ as 0008 alongside 0001–0007.
- Task 18: fix round 1/5 (7 addressed, 0 open; commits f3df9d9..7cd9c79)
- Task 18: complete (commits 2c1abd9..7cd9c79, review clean)
  - Ruling, carried into T19: comma handling in amount input. A Berlin payer typing "1,25" gets $125.00. Treat a comma followed by exactly 1–2 digits at the end as a decimal separator, accept "1,234.56" thousands style, and reject anything ambiguous as VALIDATION.
  - Task 18: minor (deferred): leftover `plain` alias; grapheme-level OG truncation; verify the ADR rule 3 server-side XFF forwarding at deploy (Phase 2).
- T19 dispatched (base 7cd9c79, sonnet)
- Task 19: review returned Needs fixes. Important: "0,500" parses as $500; dev.sh migrates any exported DATABASE_URL. Fix round 1 sent. Folded in: serial equality assertion, replay comment, ADR 0005 ticket TTL.
  - Task 19: minor (deferred): a poll:-source replay variant; CI comment wording.
- Task 19: fix round 1/5 (4 addressed, 0 open; commits d3c7b95..2f37e10)
- Task 19: complete (commits 7cd9c79..2f37e10, review clean)
- ALL TASKS COMPLETE. Next: final whole-branch review.
- Final review: With fixes (0 Critical; Important: blank From on unmatched receipts, display rounding and dust, poll liveness). One fix wave dispatched (final-fix-brief.md) with folded rulings S1–S13, including deferred T4 items S11 and S12. Ruling S9: the provider name is allowed in env keys and the webhook route path, never in UI, domain or application.
- Final fix wave done (2f37e10..2f513dd). Scoped re-review dispatched.
- Final re-review: clean (all 16 addressed). Phase 2 restore list: real compose wiring at 2f37e10; fail-closed notifier; maxBlocks wiring; production-gate integration tests; note on COPY/restore with the 0008 triggers.
