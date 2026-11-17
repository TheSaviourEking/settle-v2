# Settle V2: build design

*2026-11-16. Status: draft for founder approval.*

**Read with:**
- [docs/v2/vision.md](../../v2/vision.md): product, scope and decisions
- [docs/v2/design/LOCKED.md](../../v2/design/LOCKED.md): design language
- [docs/v2/onswitch-capabilities.md](../../v2/onswitch-capabilities.md): provider facts, verified by calls
- [docs/v2/onswitch-audit.md](../../v2/onswitch-audit.md): how the provider works, and custody

Calls marked **(my call)** are engineering defaults the founder can overturn. Everything else is already decided in those documents.

---

## 1. Intent

**Why.** Settle V1 works but cannot be trusted with growth:
- Identity is an unsigned cookie, and server actions are unauthenticated.
- Balances are a mutable number, and refunds and credits can run twice.
- The product is shaped around one provider whose records disagree with each other.

V2 rebuilds Settle so three things hold:
1. **Money is always right.** Every dollar on screen traces to a balanced ledger entry, and every entry traces to a provider event or an instruction we sent.
2. **Settle is adaptable.** Every external capability sits behind a narrow interface, so a provider can be swapped, added or brought in-house by writing one adapter, without changing the product.
3. **One product on web and mobile,** in the locked Quiet Money + the Mark language.

**Success.** Launch scope is vision §5: Core plus People. At launch:
- Reconciliation shows zero unexplained differences between our ledger and provider balances.
- No user ever sees a wrong balance.
- The second provider for any capability can be added without touching domain code.

## 2. Goals, non-goals and anti-goals

**Goals**
- Server-side identity everywhere: signed, revocable sessions, server-enforced OTP and step-up for money out.
- A double-entry, append-only ledger. Every money operation is idempotent and safe under retries, duplicates and reordering.
- Ports and adapters for every external service, including what each provider can and can't do.
- Configuration (fees, limits, flags) in the database, versioned and audit-logged, set from the admin console.
- A provable exit path: Settle can move every user's funds without the wallet provider (onswitch-audit §2a).

**Non-goals for launch**
- Owning conversion, a naira float or bank rails. These stay with OnSwitch (onswitch-audit §3–4).
- Our own wallet layer. That is the next phase, but the ports are designed for it now.
- Countries other than Nigeria. Nothing is hard-coded to Nigeria, though.
- Cards, savings, yield or any lending.

**Anti-goals** (V2 has failed even if it works):
- A balance is computed from a provider's balance field or from a webhook payload alone.
- A provider name, or provider-specific field, appears outside its adapter package.
- A retry can move money twice.
- Web and mobile behave differently for the same flow.
- A private key is readable by application code or sits in the application database.

## 3. Constraints (verified)

| Fact | Consequence |
|---|---|
| A wallet key gives full control. OnSwitch holds every key, and so does Settle (V1 database). Sends need the user key plus OnSwitch's co-signer. | Keys go to a KMS-backed vault. The exit runbook is tested before launch. Custody needs legal sign-off. |
| `/wallet/transfer` accepts **no client reference**. | A transfer that times out is in an **unknown** state. Never retry it. Resolve it by observing the result (webhook history, balance). |
| Duplicate `reference` on offramp or onramp initiate is rejected with a 400. | Use our own id as `reference`. That makes initiate idempotent, so retrying is safe. |
| Webhooks: HMAC-SHA256(service key, raw body), `x-switch-signature`. The payload is the bare payment object. Never retried. The timestamp is not signed. | Verify over raw bytes. Treat every webhook as a hint only, and dedupe it. Recover missed ones from `/webhook/history`. |
| Payment status disagreed with webhooks on 4 of 227 payments. Status is per key, and wallets are account-wide. | Status is the truth for payments. Production and sandbox keys share wallets, so never point a non-production environment at production wallets. |
| `balance` includes gas tokens (ETH/SOL). | Count only USDC and USDT. |
| About 5 requests/second, 0.6–1.7 s per call, quote TTL 5 min, minimum $1. | Rate-limit at the adapter. Prefetch quotes. Lock the quote with a drift tolerance. |
| Free plan: no wallet transaction history. AML is not enabled. | Settle runs its own screening. Our ledger, not the provider, is the record. |
| Real network fees $0.065–0.18 against an estimate of $0.05. | The sender pays a buffered estimate. The actual fee is recorded, and any difference is settled (§7.3). |

## 4. Approaches (to modularity)

1. **Modular monolith with ports and adapters** **(my call, recommended)**.
   - One API and one worker process.
   - The domain is split into modules (identity, ledger, payments, payouts, compliance, config, notifications).
   - Every external dependency is a typed port, with adapters in their own packages.
   - Providers declare what they can do, and a router picks among them.
   - It's adaptable without the operational cost of distributed services, and it fits a small team.
2. **Services per domain** (separate deployables for ledger, payouts and so on). This gives real isolation but adds distributed transactions around money, which is the hardest place to have them. It's premature at today's volume.
3. **A thin client around OnSwitch, as in V1.** This is the fastest, but it is exactly what vision §8 forbids.

Option 1 can be split into option 2 later, along the module boundaries, if scale ever demands it.

## 5. Architecture

### 5.1 Repository **(foundation decided; package names my call)**
```
apps/
  api/        Hono on Node. The only backend for web and mobile; also receives webhooks.
  worker/     Outbox consumer, provider polling, reconciliation, scheduled jobs.
  web/        Next.js (App Router): app, public pay pages, receipts, admin, marketing.
  mobile/     Expo (React Native).
packages/
  contracts/      zod schemas, API types, error codes, settings shapes. No dependencies.
  domain/         Pure rules: money math, ledger posting rules, state machines, limits. Depends on contracts only.
  application/    Use cases (receive, cash out, send, recover). Depends on domain plus the port interfaces.
  ports/          Interfaces: providers, repositories, clock, id, vault, notifier.
  persistence/    Postgres via Drizzle; migrations; repository implementations; outbox.
  adapters/onswitch/  WalletProvider, OfframpProvider, CollectionProvider, BankDirectory, RateSource.
  adapters/<kyc>/, adapters/<screening>/, adapters/<email|sms|push>/
  ui/             Design tokens, the Mark (`markPaths`), odometer, primitives for web and mobile.
  config/         Typed environment loading (secrets only; product settings live in the DB).
  observability/  Logger, tracing, metrics, redaction.
```

**Dependency rule** (enforced in CI with dependency-cruiser): `contracts ← domain ← application ← {persistence, adapters/*} ← apps/*`.
- `domain` and `application` never import an adapter.
- Only `apps/*` wire adapters to ports, in one composition root per app.

### 5.2 Ports (the adaptability seam)

All amounts cross ports as integer minor units: USD micro-units (6 decimals) and NGN kobo. Every call returns `Ok | Rejected(reason) | Unknown(evidence)`. `Unknown` is first-class: a timeout or 5xx on a call that may have moved money.

| Port | Operations | Launch adapter |
|---|---|---|
| `WalletProvider` | `createAccount(userId)`, `addresses(account)`, `balances(account)` (stablecoins only), `transfer(account, to, asset, amount, clientRef)`, `estimateFee(...)`, `observeDeposits(cursor)` | OnSwitch |
| `OfframpProvider` | `quote(...)`, `initiate(payoutId, quote, beneficiary)` (returns deposit address), `status(payoutId)` | OnSwitch |
| `CollectionProvider` | `initiateBankCollection(collectionId, ngnAmount, deliverTo: address)`, `status(collectionId)` | OnSwitch (flagged) |
| `ChainObserver` | `transfersTo(addresses, cursor)` and `receipt(txHash)`: confirmed stablecoin transfers with tx hash, log index, asset, amount and network fee paid. This is independent of the wallet provider (§15.3). | A chain indexer with address webhooks, e.g. Alchemy or QuickNode **(my call; the vendor is the builder's choice)** |
| `BankDirectory` | `banks()`, `resolveAccount(bank, number)` | OnSwitch |
| `RateSource` | `buy()`, `sell()` | OnSwitch |
| `KycProvider` | `verifyBvn`, `verifyNin`, `verifyDocument` | To choose: a Nigerian identity provider |
| `ScreeningProvider` | `screenPerson`, `screenAddress` | To choose: OnSwitch AML if enabled, else another provider |
| `KeyVault` | `holds(accountRef)`, `sign(accountRef, payload)` (no export) | Next phase. At launch only `custody-escrow`: keys imported into KMS for the exit path. |
| `Notifier` | `email`, `sms`, `push` | To choose |

**What each provider declares.** Each adapter publishes a static manifest, for example: networks and assets for receive and send, offramp countries, minimums, `supportsClientRefOnTransfer: false`, `webhooksRetried: false`, `staticDepositAddresses: false`.
- The application routes by manifest and feature flag, never by provider name. Adding Tron is a new `WalletProvider`, and "any coin" is a new payer-side adapter.
- The manifest also drives what the payer page offers, so the UI can't advertise a network nobody supports.

**Rules for every adapter** (verified in each adapter's contract tests):
- Treat provider responses as untrusted. Parse them with zod and map them to port types. Unknown fields are ignored and unknown statuses become `Unknown`.
- Never retry a call that can move money unless the provider guarantees idempotency for it (offramp `reference`: yes; wallet transfer: no).
- Webhooks are turned into `ProviderHint`s that make the worker check the status. They never post to the ledger directly.
- Rate-limit and back off inside the adapter. Read the `ratelimit-*` headers.

## 6. Ledger

- **Double-entry, append-only Postgres tables:**
  - `ledger_accounts`
  - `journal_entries` (id, kind, idempotency key, created_at, cause)
  - `postings` (entry_id, account_id, amount; one entry sums to zero per currency)

  These are enforced by a deferred constraint trigger. Updates and deletes are revoked at the database role level.
- **Accounts:**
  - `user:{id}:available` and `user:{id}:reserved`
  - `holder:{provider}:{walletAccount}`: what the provider holds for us, per asset
  - `settle:fees` and `settle:network_costs`
  - `external:payers`, `external:offramp`, `external:collections`
- **Balances** are sums of postings, kept in a projection table updated in the same transaction.
- **Idempotency.** Every entry has a unique `idempotency_key` derived from its cause, for example `deposit:{chain}:{txHash}:{logIndex}` or `payout:{id}:complete`. Posting the same cause twice is a no-op.
- **Sources of entries.** Entries are only created by use cases, from an observed provider fact or a user instruction. There is no endpoint that sets a balance. Admin corrections are journal entries of kind `adjustment`, need two approvers, and are audit-logged.

## 7. Money flows

Each flow is a persisted state machine (`domain`), driven by the outbox (`worker`). Every transition is one database transaction: state change, postings and outbox messages together.

### 7.1 Getting paid (crypto)
`payment_link` → payer sees addresses for the networks the manifest supports → deposit observed → the deposit is counted toward a link if it matches one (amount or note); otherwise it is a general receive.

The deposit is observed through `ChainObserver` (§15.3); OnSwitch webhooks only prompt an earlier check. Links are matched to payer intents (§15.6).

**Posting:** Dr `holder` / Cr `user:available`, keyed by the on-chain transaction. Non-stablecoin deposits are recorded as `unsupported_asset_held`, shown in admin, and never credited.

### 7.2 Cash-out
1. **Quote.** Fetch the rate and Settle's fee from config, and lock both for 5 minutes. Store the quote.
2. **Confirm.** Step-up auth, a limits check, screening, and the 24-hour recovery hold check.
3. **Reserve.** Dr `available` / Cr `reserved`.
4. **Initiate.** `OfframpProvider.initiate(payoutId)`; this can safely be retried because the reference is our id. It returns the deposit address. If the provider's rate has drifted past the tolerance (config, default 0.5%), cancel, release the reserve, and requote.
5. **Fund.** `WalletProvider.transfer` to the deposit address.
   - On `Unknown`, the payout goes to `funding_unknown`.
   - The worker resolves it from the offramp status (deposit received or not) and wallet webhook history. It never transfers again until the status proves no deposit arrived and the deposit window has closed.
6. **Track.** Poll `status` until it is terminal.
7. **Complete.** Dr `reserved` / Cr `holder` (principal plus fee split), and Cr `settle:fees` for the developer fee recorded.
8. **Fail, before funding.** Release the reserve.
9. **Fail, after funding.** The state is `returning`. The user sees "your money is with our payout partner and coming back". Release the reserve only once the funds are observed back in the wallet.

### 7.3 Send to a Settle user
1. Show the amount plus the network fee: the estimate times a buffer (config, default 1.5×, at least $0.10).
2. Reserve the amount plus the fee, then transfer.
3. When the deposit is observed on the recipient's side, post their credit through 7.1. Link it to the send by transaction hash, so the recipient is credited once.
4. When the actual fee is known, charge the actual fee and release the rest of the buffer.

If the transfer is `Unknown`, resolve it as in 7.2 step 5.

### 7.4 Naira bank transfer (flagged)
`CollectionProvider.initiateBankCollection` delivers to the user's wallet address. The waiting screen follows the collection's status, but **the credit comes only from the deposit observation** (7.1), never from the collection status. That prevents double-crediting.

Wrong-amount or late transfers follow the provider's refund rule, which is to be confirmed with OnSwitch.

### 7.5 Reconciliation (worker, every 15 min, plus on demand)
- Per wallet: the provider's stablecoin balance against our `holder` balance, net of in-flight items.
- Payouts and collections: our state against provider status.
- Missed webhooks: `/webhook/history?status=FAILED`.

Differences open a `recon_case` with an evidence trail. A correction is a proposed `adjustment` entry that needs approval; reconciliation never auto-credits. The ops console shows this (already designed).

## 8. Reliability
- **Outbox.** `outbox` table written in the same transaction as the state change. The worker claims rows with `FOR UPDATE SKIP LOCKED`, with exponential backoff and a dead-letter state shown in admin. No Redis at launch.
- **Inbound webhooks.** Verify the HMAC over raw bytes, store the raw body, dedupe on a body hash, return 200 quickly, and enqueue a hint.
- **Kill switches.** These are flags: payouts paused, sends paused, collections paused, and per-provider disable. The UI shows "payouts paused, your money is safe".
- **Timeouts.** Every external call has a deadline. For money-moving calls, a deadline or 5xx gives `Unknown`.

## 9. Identity, access and security (fixes the V1 criticals)
- **Sessions.** An opaque random token stored hashed in Postgres. Web uses an httpOnly, Secure, SameSite=Lax cookie; mobile uses Expo SecureStore with a bearer header. Sessions are bound to a device record and can be revoked.
- **Server-side checks.** Every route resolves the session on the server (`requireSession`). No user id is ever accepted from a client body.
- **Sign-in** is a code by SMS or email, verified on the server: rate-limited, single-use, 10-minute expiry.
- **Step-up.** A fresh code or passkey is needed for cash-out, send, bank changes and contact changes.
- **Recovery.** Re-verify the bank account plus an identity check, then set a new contact. That sets `money_out_locked_until = now + 24h`. The old contact gets an "It wasn't me" path that freezes the account.
- **Admin.** A separate admin identity with passkeys required, roles, and an append-only audit log of every action and settings change.
- **Public pages** read from a `public_profile` projection that contains only display name, username, verified-bank flag and the Mark seed.
- **PII.** Encrypted columns for BVN, NIN and document references, and log redaction in `observability`.
- **Keys.** At V1-to-V2 import, the encrypted keys move into the KMS escrow (`KeyVault`) and are dropped from application tables. The exit runbook (sweep a test wallet with only the escrowed key) is rehearsed before launch.

## 10. Configuration
These tables are versioned and effective-dated, with audit logs:
- `fee_schedules`
- `limit_tiers` (T1/T2/T3 per day and per transaction, per direction)
- `feature_flags` (typed; global, per-user or percentage)
- `risk_settings` (drift tolerance, fee buffer, deposit window)

A quote or transaction stores the version it used. Clients receive resolved values from the API. The shapes live in `contracts`.

## 11. First vertical slice
**Sign up → payment link → money arrives → receipt**, end to end on web: proven against the fakes and recorded OnSwitch responses (§15.1). It covers:
- **Contracts and architecture checks:** the contracts package, the dependency rule in CI, and the composition roots.
- **Identity:** sessions, sign-in code, sign up with bank-name verification (`BankDirectory`), and username.
- **Wallet and ledger:** `WalletProvider.createAccount`, ledger accounts, and deposit observation through webhook hint, status and posting.
- **Pages:** public pay page and receipt page with the Mark.
- **Ops:** the outbox, the worker, and a minimal admin view of journal entries.
- **Tests:** contract tests for the OnSwitch adapter against recorded real responses, with PII scrubbed.

Cash-out comes next (7.2), then send (7.3), then mobile parity.

## 12. Validation
- `pnpm turbo build typecheck lint test` in CI. The dependency-cruiser rule fails the build.
- **Domain:** property tests for ledger invariants: every entry balances, duplicate causes are no-ops, and reserve plus release returns to the start.
- **Concurrency:** state-machine tests that replay events in shuffled and duplicated order and assert the same final ledger.
- **Adapters:** contract tests per adapter. A fake provider implements each port for local development and end-to-end tests.
- **Webhooks:** verification tested with real captured signatures.

## 13. ADRs to write first
1. Modular monolith with ports and adapters.
2. Double-entry ledger; balances only from postings.
3. Outbox on Postgres, no queue service.
4. `Unknown` outcomes and the no-blind-retry rule for money movement.
5. Sessions: opaque tokens and step-up.
6. Key custody: KMS escrow at launch; own wallet layer next.
7. Config in the database, versioned.

## 14. Left to the builder
- Library-level choices inside the rules above, e.g. the test runner or HTTP client.
- Hosting **(my call: web on Vercel; api and worker on a long-running Node host; managed Postgres)**.
- The schema details beyond the tables named.

## 15. Calls settled after the builder review **(all my calls; founder can overturn)**

These override anything earlier in this document that conflicts with them.

### 15.1 Environments
- **Local and CI** run against a `FakeProvider` for every port, plus OnSwitch contract tests replaying recorded real responses with PII scrubbed. The first slice is "done" when it passes there end to end.
- **Staging** uses a separate OnSwitch account. Ask OnSwitch for one. Until it exists, staging runs on the fakes. A sandbox key is never configured anywhere, because sandbox keys can see live wallets.
- **Before launch,** the founder runs one real-money smoke test on production, about $10, using the `run.mjs` steps against V2.

### 15.2 Moving from V1 to V2 (its own plan, after cash-out works; a launch blocker)
- **Cutover is a freeze, not a parallel run.** V1 money-out is switched off, then the import runs. Webhook `callback_url`s are re-pointed to V2 and wallet keys are escrowed. Then V2 opens. V1 and V2 never both move money from the same wallets.
- **Opening balance per user:** the on-chain stablecoin balance of their wallets at the freeze, from `ChainObserver`, not from the provider's balance field.
  - It is compared with V1's database balance.
  - Any difference over $0.01 becomes a reviewed `recon_case` before that user's opening entry is posted.
  - The opening entry is a one-off journal kind, `opening_balance`, backed by an attested snapshot. The rule that balances never come from a provider applies at runtime; this one-off import is the exception.
- **The import is rehearsed** against a copy of production data at least twice, with the reconciliation report reviewed.

### 15.3 Finding deposits: independent of OnSwitch
- Credits come only from confirmed on-chain transfers observed through `ChainObserver`, keyed `deposit:{chain}:{txHash}:{logIndex}`.
- OnSwitch webhooks and balances are hints and cross-checks only.
- This removes any dependence on OnSwitch's paid plan, its unretried webhooks, or its transaction history. It also makes the next-phase wallet layer a drop-in.
- A balance rise with no matching transfer is never credited. It opens a `recon_case`.

### 15.4 One dollar currency
- User accounts, fees and limits are in a single ledger currency, `USD` (micro-units). Users hold dollars, not tokens.
- Holder accounts are **per asset** (`holder:onswitch:{wallet}:USDC`, `…:USDT`) so reconciliation can compare like with like.
- Moving between assets inside the provider (it pools and routes for us) posts through `settle:asset_conversion` at par, 1:1.
- Any non-par result (slippage, a real fee) is posted there explicitly and shows up in admin. Its running balance is a monitored metric.

### 15.5 Cash-out funding
- `OfframpProvider.initiate` takes a `funding` argument: `{ mode: "from_account", account }` or `{ mode: "deposit_address" }`.
- The adapter manifest says which it supports.
- **Launch default:** `deposit_address` plus `WalletProvider.transfer`. This is the two-step flow V1 has run 61 times; §7.2 is written for it.
- **Behind a flag:** `from_account`, OnSwitch's one-call wallet-funded offramp. It removes the unretryable transfer. It is switched on only after the founder's smoke test proves it, and then becomes the default.

### 15.6 Linking a deposit to a payment link and payer
- The pay page asks the payer for **their name and an optional note** before it shows how to pay. This creates a `payment_intent` with the expected amount and a 2-hour window.
- **Matching:** the first unmatched intent for the same user with an exactly equal amount, inside the window, oldest first.
- If none match, or the match is ambiguous, the deposit is credited as a general receive. The user can attach it to a link in one tap.
- The money is credited either way; matching only affects the label.
- Receipts show the payer's name as **stated by the payer**. Only the bank-transfer path, which uses one virtual account per collection, gives an exact, verified match.

### 15.7 People scope at launch
- **In:**
  - Send to a Settle user (§7.3)
  - Request money: a payment link addressed to a person, with a notification
  - Trust profile: member since, verified bank and payments received, from the `public_profile` projection
  - **Withdraw to a crypto wallet**. Production shows users already do this: 68 sends, $1,628. Removing it would be a regression. Its terms:
    - it sits in Settings, one level down, behind "Paying from a crypto wallet?"-style disclosure
    - Tier 2 or higher only
    - every address is screened with `ScreeningProvider`
    - a new address has a 24-hour cooling-off period
    - the sender pays the network fee
    - same `Unknown` rules as §7.3
- **Out of launch:** getting paid before sign-up. Holding funds against a username with no wallet is a custody and ledger question that waits for the lawyer.

### 15.8 Smaller points
- **Settle's fee.** It is posted to `settle:fees` from the developer fee each payment reports. The provider's payout address for it (`developer_recipient`) is a config value. Reconciliation checks the fees received on-chain at that address, through `ChainObserver`.
- **Network fee on sends.** It is measured exactly from the transaction receipt, via `ChainObserver.receipt`: the USDC fee transfer in the same transaction. Not from webhooks, not from balance differences.

## 16. Waiting on others (do not block the slice)
- **Lawyer:** the custody model. This could change §9 (keys) and the launch.
- **OnSwitch:**
  - key storage and access to the co-signer
  - a platform-only key mode
  - plan tiers
  - enabling AML
  - webhook retries
  - refunds for wrong-amount collections
  - written approval of the per-user wallet model
- **Founder:**
  - KYC provider
  - notification providers
  - the confirmations pending from the design review
