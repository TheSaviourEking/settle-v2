# OnSwitch (Switch) — Capability Map for Settle V2

Research date: 2026-11-16. Status: complete for public sources. Everything that needs OnSwitch to confirm is in §9.

**Source tags**
- `[docs: URL]`: the public docs at docs.onswitch.xyz (Mintlify). The full index is at https://docs.onswitch.xyz/llms.txt and the machine-readable spec at https://docs.onswitch.xyz/openapi.json (OpenAPI 3, v1.0.0, contact "Switch Labs").
- `[spec]`: shorthand for `[docs: https://docs.onswitch.xyz/openapi.json]`.
- `[site]`: the marketing site onswitch.xyz. It is a single-page app, so the Terms of Use, Privacy Policy, AML/CFT Policy and footer text were read from its JS bundle.
- `[probe]`: unauthenticated requests I sent to https://api.onswitch.xyz on 2026-11-16. A live route returns **401** "Access key not found". A route that does not exist returns **404** "Resource does not exist". No API key was used.
- `[V1 code: path:line]`: this repo, read-only.
- `[inferred]`: my own reasoning, not confirmed by a source.

Brand note: the product is called **"Switch"**. "OnSwitch" is only the domain. The legal entities seen are **Switch Labs Ltd.** (Nigeria, the contracting party in the Terms), **Switch Labs Inc.** (copyright line) and **Switch Global Inc.** (claims US FinCEN MSB registration) [site].

---

## 0. Top findings (read this first)

1. **The wallets are not custodial in the way Settle V1 assumes.** Switch markets them as **"non-custodial"**. `POST /wallet/create` returns the wallet's **`private_key`** to the developer [docs: https://docs.onswitch.xyz/wallet.md], [docs: https://docs.onswitch.xyz/guides/create-wallet.md]. V1 stores that key AES-encrypted in Settle's `users.wallet_private_key` column [V1 code: src/lib/actions.js:325-336, 1021-1023]. Switch also keeps the key: it signs every API transfer server-side, and `POST /wallet/export` returns the key again on request [spec]. So control is **shared**. Both Switch, through the service key, and Settle, through the stored key, can move user funds. The V2 premise that "Settle does NOT hold money" is not true while Settle stores these keys. This is the biggest legal and design question (§7, §9).
2. **Switch does no end-user KYC.** Switch runs KYB on the business only: "we do not run KYC on your end customers… Customer due diligence your business owes under applicable law remains your responsibility" [site: FAQ, AML/CFT Policy §5]. V1's `createIdentity()` calls `POST /account/identity`, which is **not in the spec and returns 404 live** [probe]. It is dead code and nothing calls it [V1 code: src/lib/providers/onswitch.js:205-248]. The only identity-related API is **AML screening** (`/compliance/aml/lookup`), which covers PEP and sanctions checks on individuals, businesses and wallets [spec].
3. **The Terms may not allow Settle's model without approval.** The Acceptable Use clause prohibits using the Service "to conduct transactions on behalf of another merchant or business without Switch's prior written approval" [site: Terms §4]. The Terms are written for merchants settling to their *own* bank account ("Settlement means the disbursement of fiat currency to a Merchant's designated bank account") [site: Terms §1]. Settle needs written confirmation that per-user wallets and payouts to users' banks are allowed.
4. **Developer fees are now paid out automatically.** Since 2026-03-10 the fee goes to `developer_recipient` when each payment completes [docs: https://docs.onswitch.xyz/changelog.md], [docs: https://docs.onswitch.xyz/developer_fee.md]. `GET /developer/fees` and `POST /developer/withdraw` are still in the OpenAPI file but **return 404 live** [probe]. V1's admin dev-fee stats and withdraw features call those dead endpoints [V1 code: app/api/admin/stats/route.js, app/api/admin/dev-fees/withdraw/route.js].
5. **There are no idempotency keys anywhere.** The API has no `Idempotency-Key` header. `reference` (UUID) is optional on offramp, onramp and swap initiate, and `/wallet/transfer` takes no client reference at all [spec]. V1 re-credits the user's DB balance whenever `/wallet/transfer` returns an error, including network errors and timeouts [V1 code: src/lib/actions.js:695-747, src/lib/providers/onswitch.js:485-488]. That is a double-spend vector (§8).
6. **Several features V1 does not use would remove fragile V1 code:**
   - `wallet` on `/offramp/initiate` funds the offramp straight from the Switch wallet. That replaces V1's two steps: initiate, then `/wallet/transfer` to the deposit address.
   - `beneficiary.wallet` on onramp delivers into a Switch wallet ID instead of a raw address supplied by the client.
   - `refund_address` sets where failed or expired deposits go.
   - `GET /wallet/{id}/transaction/{reference}` replaces V1's page-scanning lookup.
   - `/beneficiary/*` saves payout bank accounts.
   - `/coverage`, `/asset` and `/rates` give live corridor, asset and rate metadata.
   - `/payment/history` and `/payment/summary` support reconciliation.
   - `/compliance/aml/*` gives AML screening.
   - `exact_output` lets the user ask for an exact naira amount.
   - `reason`, `narration` and `sender_name` control what appears on the bank transfer.
7. **The unified balance makes V1's cross-chain swap logic unnecessary, and that logic is broken.** Switch wallets hold one balance across chains, and `/wallet/transfer` sends to any chain from it [docs: https://docs.onswitch.xyz/wallet.md]. V1's multi-chain settlement calls `/swap/initiate`, which only returns a deposit address. V1 never funds that address. It sleeps 5 seconds and carries on [V1 code: src/lib/actions.js:518-545]. Its "reversal" swaps have the same problem.

---

## 1. Platform basics

| Topic | Fact | Source |
|---|---|---|
| Base URL | `https://api.onswitch.xyz` for both sandbox and live | [docs: https://docs.onswitch.xyz/sandbox.md] |
| Auth | Header `x-service-key: <key>`. There is a separate **sandbox** key and **live** key; the key alone selects the environment, and keys are not interchangeable | [docs: https://docs.onswitch.xyz/authentication.md], [docs: https://docs.onswitch.xyz/sandbox.md] |
| Getting keys | Onboarding call, then dashboard `app.onswitch.xyz`, then API keys / developer section. Keys can be rotated from the dashboard | [docs: https://docs.onswitch.xyz/quickstart.md], [docs: https://docs.onswitch.xyz/authentication.md] |
| Sandbox | "Transactions are simulated and carry no real-world value". Runs on "Mainnet (Simulated)". Business onboarding is usually auto-approved, but PEP screening can still block it | [docs: https://docs.onswitch.xyz/sandbox.md] |
| Response envelope | `{ success, message, timestamp, data }`. Paginated lists use `data: { data: [], page, limit, total, pages }`. Max `limit` is 100, default 10 | [spec] |
| Errors | Only `400` is documented. `401` "Access key not found" when the key is missing | [spec], [probe] |
| Rate limits | **Not documented.** Live responses carry IETF draft headers `ratelimit-limit: 5`, `ratelimit-policy: 5;w=1`, `ratelimit-remaining`, `ratelimit-reset`, which looks like 5 requests/second. Observed on an unauthenticated request; authenticated limits unknown | [probe] |
| Health | `GET /health` gives 200 with uptime and memory. `GET /` returns "I am okay". Hosted on Railway (`server: railway-hikari`) | [probe] |
| Idempotency | No idempotency header. The only dedupe handle is an optional `reference` (UUID) on payment initiates. Whether a duplicate `reference` is rejected is **not documented** | [spec] |
| SDKs | The docs and site mention "SDKs", "checkout widget" and "plugins". No public SDK was found on npm or GitHub (github.com/onswitch is an unrelated 2014 account) | [docs: https://docs.onswitch.xyz/introduction.md], [site], [probe: npm/GitHub search] |
| Dashboard | Partners business dashboard, live since 2026-04-21 | [docs: https://docs.onswitch.xyz/changelog.md] |

**Legacy path aliases.** These older paths are still live (401, not 404): `GET /status` (now `/payment/status`) and `GET /requirement` (now `/beneficiary/requirement`) [probe]. These old paths are **gone** (404): `/offramp/get-rate`, `/swap/get-quote`, `/wallet/estimate-fee`, `/wallet/rescue-token`, `/confirm-deposit`, `/payments`, `/summary`, `/assets`, `/webhooks`, `/developer/fees`, `/developer/withdraw`, `/account/identity` [probe]. The repo's `docs/onswitch-api.md` lists several of these dead paths and is stale.

---

## 2. Products and capabilities

### 2.1 Stablecoin wallets

- **Model:** Switch calls them **"non-custodial"** wallets with one "unified balance" across chains. `POST /wallet/create` returns `private_key` **once**: "store it securely; Switch cannot show it again later except via POST /wallet/export". The docs tell you to store `data.private_key` "for custody and signing" [docs: https://docs.onswitch.xyz/guides/create-wallet.md].
- **Who controls funds:** Every transfer is executed server-side by Switch on the strength of the service key; the developer never signs anything [spec: /wallet/transfer]. Switch can also re-export the key [spec: /wallet/export]. **Control is shared** [inferred].
- **Per-user:** You can create any number of wallets. Each has a `name`, an `id` (24-hex string) and an optional `callback_url`. `GET /wallets` lists them, filterable by `name` or `address` [spec]. Nothing in the docs limits wallets to one per business. Whether one wallet per end user is allowed is a Terms question (§7).
- **Addresses:** One EVM address shared by all EVM chains (BASE, ETHEREUM, POLYGON, BSC, ARBITRUM, OPTIMISM, GNOSIS, AVALANCHE, MONAD, PLASMA, LINEA, MANTLE, HYPEREVM, BERACHAIN, SONIC), plus a separate SOLANA address. **No Tron address is returned**, even though `tron:usdt` is a supported asset [spec: /wallet/create response].
- **Chains/assets for wallets:** Per the wallet page, USDC and USDT on 16 chains: Solana, Ethereum, Base (USDC only), BNB, Arbitrum, Optimism, Polygon, Avalanche, Monad (USDC), Sonic (USDC), Berachain (USDC), Mantle (USDT), Linea, HyperEVM (USDT), Plasma (USDT) [docs: https://docs.onswitch.xyz/wallet.md]. The 2026-02-01 changelog also lists Blast, Manta and Mode, which are not in the current wallet table [docs: https://docs.onswitch.xyz/changelog.md]. `GET /asset` returns a per-asset `wallet_supported` flag, which is the authoritative source [spec].
- **Unified balance:** "Spending or transferring draws from that unified view". You can send to any supported chain "regardless of what blockchain or stablecoin funds was deposited". Network fees are paid in stablecoin, so no gas token is needed [docs: https://docs.onswitch.xyz/wallet.md].
- **Balance:** `GET /wallet/{id}/balance` returns `{ balance, balance_in_usd, breakdown: [{ id: "base:usdc", balance, balance_in_usd }] }`. It is described as the "unified spendable" balance [spec].
- **Unsupported tokens:** Tokens that are not USDC/USDT on a supported chain do not count toward the balance. `POST /wallet/rescue` sends them out by contract address (EVM or Solana) [docs: https://docs.onswitch.xyz/wallet.md].
- **Fees:** `POST /wallet/fee` estimates the network fee, e.g. `estimated_fee: 0.18316`. Marketing says "as low as $0.05" depending on chain and amount [spec], [docs: https://docs.onswitch.xyz/changelog.md].
- **Cash-in options:** Wallets can be funded by on-chain deposit to their addresses, or by onramp with `beneficiary: { wallet: <wallet id> }` [spec: InitiateOnrampBeneficiaryByWallet], or by a swap into a wallet [spec: InitiateSwapBeneficiaryByWallet].
- **Cash-out options:** Wallets can pay out by on-chain transfer, or fund an offramp directly with the `wallet` field (live since 2026-04-14) [docs: https://docs.onswitch.xyz/changelog.md], [spec: /offramp/initiate `wallet`].

### 2.2 Offramp (stablecoin to local fiat)

- **Flow:** `POST /offramp/initiate` returns `status: AWAITING_DEPOSIT` and a `deposit { amount, address, asset, note[] }`. The default deposit address is **single-use and expires after 30 minutes**. The payout happens automatically once the deposit lands. If you pass the `wallet` field, the payment is funded from the Switch wallet instead [docs: https://docs.onswitch.xyz/guides/stablecoin-to-ngn.md], [spec].
- **Wrong deposit amount:** "If less or more amount than specified… is sent, the deposit will be processed based on the amount sent, so long as it is within the limits" [docs: https://docs.onswitch.xyz/guides/stablecoin-to-ngn.md].
- **Countries and rails (offramp):** 21 African countries [docs: https://docs.onswitch.xyz/countries.md].
  - Nigeria (NGN) uses **Bank** only.
  - Kenya and Tanzania use Mobile money and Bank.
  - South Africa (ZAR) uses Bank.
  - The rest are Mobile money only: BJ, CM, CI, CD, ET, GA, GM, GH, GN, LR, MW, ML, RW, SN, SL, UG, ZM.
  - Currencies: CDF, ETB, GHS, GMD, GNF, KES, LRD, MWK, NGN, RWF, SLE, TZS, UGX, USD, XAF, XOF, ZAR, ZMW [spec: CurrencyCode].
  - The marketing site claims "30+ fiat currencies" and "150+ countries". The docs only show the 21 above [site].
  - V1's `src/lib/countries.ts` has 40 countries, including Europe and the US, copied from an older doc. Those are not in the current coverage [V1 code: src/lib/countries.ts].
- **Nigeria corridor:** BANK rail. Settlement time is "30-120 seconds". Limits are **$1 min / $100,000 max per transaction** (USD notional). Both ONRAMP and OFFRAMP are supported [spec: /coverage example], [docs: https://docs.onswitch.xyz/guides/get-currencies.md]. Other examples: GH MoMo is $10–$100k at 5–10 min; ZA bank is $100–$100k, offramp only [spec]. The guide's response example says NG settlement is "5-10 minutes" and the quote example says "Same day", so the live `/coverage` response is the authoritative source.
- **Fields on initiate** [spec]:
  - Required: `amount`, `country`, `asset`, `beneficiary`.
  - Optional: `wallet`, `currency`, `channel`, `sender_name` (NG bank only), `narration`, `exact_output`, `callback_url`, `reference` (UUID), `reason` (enum, see §2.10), `developer_fee` (0–100 %), `developer_recipient`, `refund_address`, `static`.
- **Beneficiary shapes:**
  - NG bank: `{holder_type, holder_name, account_number, bank_code}`.
  - GH MoMo: `{holder_type, holder_name, mobile_network, mobile_number}`.
  - Other countries: extra fields such as `holder_city`, `holder_postal_code`, `holder_street`.
  - Saved beneficiary: `{ id }`.
  - Use `GET /beneficiary/requirement` to get the per-country field list and regexes [spec].
- **`exact_output: true`:** `amount` becomes the fiat amount to deliver, e.g. exactly ₦10,000 [docs: https://docs.onswitch.xyz/guides/stablecoin-to-ngn.md].
- **`static: true`:** The same deposit address is reused for the same beneficiary. Supported on Solana since 2026-04-06 [docs: https://docs.onswitch.xyz/changelog.md].
- **Response or status object:** `status`, `type`, `reference`, `beneficiary` (ID), `rate`, `developer_fee {amount, amount_usd, currency, network, recipient}`, `source`, `destination`, `deposit`, and `meta`. In `meta`, `session_id` is the NIBSS-style bank session ID once paid, and `hash`/`explorer_url` appear once the deposit is on-chain. Also `created_at` and `updated_at` [spec: PaymentTransactionData], [docs: https://docs.onswitch.xyz/webhook.md].
- **Statuses:** `AWAITING_DEPOSIT`, `PROCESSING`, `COMPLETED`, `FAILED`, `REVERSED`, `SCHEDULED` (delayed by liquidity), `BLOCKED` (compliance/risk) [docs: https://docs.onswitch.xyz/webhook.md]. The schema enum lists only the first four [spec]. V1 also handles `SUCCESS` and `CANCELLED` [V1 code: src/lib/constants.ts:23-33]. Neither appears in the current docs.

### 2.3 Onramp (local fiat to stablecoin)

- **Flow:** `POST /onramp/initiate` returns a **dynamic bank account**. The example is "Switchlabsltd Checkout" at Safehaven Microfinance Bank, bank_code 090286. It is valid for 30 minutes and single-use, and the response includes `deposit.expires_at` [spec: /onramp/initiate example]. For mobile money, a `payer {mobile_number, mobile_network}` is required [spec].
- **Delivery:** The `beneficiary` can be a Switch wallet `{wallet: id}`, a saved beneficiary `{id}`, or an external `{holder_type, holder_name, wallet_address}` [spec].
- **Coverage:** Multi-currency collection has been live since 2026-05-20. Supported currencies are NGN, GHS, CDF, GMD, KES, LRD, MWK, RWF, SLE, TZS, UGX, XAF, XOF and ZMW [docs: https://docs.onswitch.xyz/changelog.md].
- **Quote example:** `settlement: "Instant"`. Fees are in fiat (`fee.currency: NGN`) [spec: /onramp/quote].
- **Persistent virtual accounts:** **Not offered in the docs.** Only per-transaction dynamic accounts are documented. The Terms list "virtual accounts" as part of the Platform [site: Terms §1]. Open question (§9).

### 2.4 Swaps

- `POST /swap/quote` takes `{amount, from_asset, to_asset, exact_output}` [spec].
- `POST /swap/initiate` is **deposit-based**: you send `from_asset` to a 30-minute single-use deposit address. Output goes to `beneficiary` (`{wallet_address}`, `{wallet}` or `{id}`). It supports `callback_url`, `reference`, `developer_fee`, `developer_recipient` and `refund_address` (which must be on the source chain) [spec], [docs: https://docs.onswitch.xyz/guides/swap-stablecoins.md].
- Assets: USDC/USDT across all chains, plus `base:cngn` and `bsc:cngn` [spec: AssetCode]. The changelog says CNGN is offramp-only and that Stellar USDC was added on 2026-03-30. Stellar is not in the current AssetCode enum [docs: https://docs.onswitch.xyz/changelog.md].
- For wallets holding a unified balance, swaps are usually unnecessary, because `/wallet/transfer` can output any chain or asset [inferred from docs: https://docs.onswitch.xyz/wallet.md].

### 2.5 Transfers

- `POST /wallet/transfer` [spec] takes:
  - `wallet_id` (required)
  - `asset` (required)
  - `recipient` (required; EVM or Solana address)
  - `amount`, or `full_balance: true`
  
  **It has no `reference`, `callback_url` or developer-fee field.**
- The response includes `reference` (generated by Switch), `transaction_hash`, `explorer_url`, `type: "transfer"` and `status: "processing"`. It also has `sender`/`receiver` and `fee {amount, assets[]}`, plus `input` and `output`; the example shows a `base:usdc` input and an `arbitrum:usdc` output.
- The docs never distinguish internal from on-chain transfers. Every transfer has a `transaction_hash`, so every transfer appears to be on-chain [inferred]. There is no documented free internal ledger move between two Switch wallets. Question in §9.
- To check a transfer, call `GET /wallet/{id}/transaction/{reference}` [spec]. A **wallet webhook** with `type: send` also fires [docs: https://docs.onswitch.xyz/webhook.md].

### 2.6 KYC, identity and compliance

- **KYB only, on the business.** Required documents include CAC certificate, MEMART, CO2/CO7 forms, board resolution, TIN, ID for directors and for UBOs holding 5% or more, and BVN [site: Terms §7, AML Policy §5.1-5.2].
- **No KYC on end users:** "Switch does not perform KYC on Merchants' own customers on their behalf; each Merchant remains responsible" [site: AML Policy §5].
- **Who Switch will not serve:** PEPs, sanctioned parties, FATF-blacklisted jurisdictions and anonymous customers. Switch screens "Merchants, beneficial owners, and transaction counterparties" against UN, OFAC SDN, EU and UK lists. Suspicious activity is reported to the NFIU [site: AML Policy §6-8].
- **AML API:** `POST /compliance/aml/lookup` takes a `type` of INDIVIDUAL (`name`, `country`, `date_of_birth`), BUSINESS (`name`, `country`, `date_of_incorporation`, `registration_number`) or CRYPTO_WALLET (`wallet_address`). It returns a `status` of PENDING, REJECTED, APPROVED or REVIEW, plus `matches[] {certainty, name, flags[] e.g. "PEP", last_updated}` [spec]. `GET /compliance/aml/history` gives a paginated history. Live since 2026-05-13 [docs: https://docs.onswitch.xyz/changelog.md].
- **Possible future KYC:** The schema has `ComplianceType: KYC | KYB | AML` and `ComplianceCategory: … | IDENTITY`, which hints at a KYC product that has no endpoint yet [spec].
- **`/account/identity`:** Returns 404 [probe]. It is not a real endpoint.

### 2.7 Banks and account-name resolution

- `GET /institution?country=NG[&currency][&channel=BANK|MOBILEMONEY]` returns `[{code, name, country}]` [spec].
- `POST /institution/lookup` takes `{country, beneficiary: {account_number, bank_code}}` and returns `{bank_code, account_number, account_name}`. For mobile money it takes `{mobile_network, phone_number}` [spec].

### 2.8 Rates and quotes

- **Indicative rates:** `POST /offramp/rate` and `POST /onramp/rate` take `{asset?, country, currency?, channel?}` and return `{rate}`. `GET /rates?direction=` returns all currencies [spec]. "Always re-fetch the rate immediately before creating a transaction" [docs: https://docs.onswitch.xyz/guides/get-rate.md].
- **Quotes:** `POST /offramp/quote` and `/onramp/quote` take `{amount, country, asset, currency?, channel?, exact_output?, developer_fee?, developer_recipient?}`. `/offramp/quote` also takes `wallet` [spec]. They return:
  - `rate` and `expiry`
  - `settlement` (text) and `channel`
  - `fee {total, platform, developer, currency}` and `fee_inclusive`
  - `source` and `destination`
- **Quote lifetime (TTL):** The examples show about 5 minutes for on/offramp and about 15 minutes for swap. One guide example shows about 65 minutes [spec], [docs: https://docs.onswitch.xyz/guides/get-quote.md].
- **No rate locking:** Initiate does **not** take a quote ID. "Create the transaction promptly… or request a fresh quote" [docs: https://docs.onswitch.xyz/guides/get-quote.md]. The rate is fixed at initiate time, and the initiate response returns `rate` and `destination.amount` [spec]. Whether that rate holds for the full 30-minute deposit window is not documented (§9).
- **Pricing:** Not published. The Terms say "Switch charges a settlement fee per Transaction" [site: Terms §9]. In quote examples `fee.platform` is 4.5 of 5 total on 100 USDC. This is illustrative only.

### 2.9 Developer fees (how Settle earns)

- **Mechanism:** Pass `developer_fee` (a percentage, 0–100) and `developer_recipient` (an address) on quote and initiate. This works for **offramp, onramp and swap** [spec]. The fee is computed "from the stablecoin side". It is **paid out automatically to `developer_recipient` when the payment completes** [docs: https://docs.onswitch.xyz/developer_fee.md].
- **Recipient constraint:** "developer_recipient wallet address must be able to receive the stablecoin and network of the payment" [docs: https://docs.onswitch.xyz/developer_fee.md]. V1 handles this by choosing between an EVM and a Solana fee wallet [V1 code: src/lib/providers/onswitch.js:77-83].
- **Visibility:** The fee shows as `developer_fee {amount, amount_usd, currency, network, recipient}` on the payment object, and as `fee.developer` on quotes [spec].
- **`GET /developer/fees` and `POST /developer/withdraw`:** Still in the spec, which says the withdraw auto-swaps to the requested asset. Both return **404 live** [probe]. They were superseded by the automatic payout [inferred from changelog 2026-03-10].
- **No fee on wallet transfers:** `/wallet/transfer` has no developer-fee field [spec]. Settle cannot earn through Switch on plain wallet sends. It would have to transfer a fee itself as a separate send [inferred].

### 2.10 Saved beneficiaries and payment reasons

- `POST /beneficiary/create` takes `{direction, country, currency?, channel?, beneficiary}` and returns `{id}`. `GET /beneficiary/fetch` returns a paginated list, filterable by country, currency, channel, category or search [spec]. Since 2026-04-13 you can pass `beneficiary: {id}` on initiate instead of the full details [docs: https://docs.onswitch.xyz/changelog.md]. Note that the spec text says "GET /payment/beneficiary", but the real path is `/beneficiary/fetch` [spec].
- **`reason`:** 34 codes, including `SALARY_PAYMENT`, `SERVICE_CHARGES`, `COMPUTER_SERVICES`, `ADVISORY_FEES`, `INFLUENCER_PAYMENT`, `PERSONAL_TRANSFER` and `OTHER`. Some countries require it [docs: https://docs.onswitch.xyz/reasons.md]. For freelancer payouts, `SERVICE_CHARGES`, `COMPUTER_SERVICES` or `ADVISORY_FEES` fit better than V1's implicit nothing [inferred].

### 2.11 Status, history and reporting

- `GET /payment/status?reference=…` or `?address=<deposit address>` returns the full payment object [spec]. The legacy alias `/status` is still live [probe].
- `POST /payment/confirm` takes `{reference, hash}` and manually confirms a deposit. `hash` is required for OFFRAMP. Use it when a deposit is not detected automatically [spec].
- `GET /payment/history` is filterable by type (OFFRAMP, ONRAMP, SWAP, WALLET), status, search and dates [spec].
- `GET /payment/summary` returns volume, count, fee_collected, and breakdowns by asset, network, status, week and month [spec].
- `GET /wallet/{id}/transactions` lists transactions with `type` send, receive or fee and `status` successful (other values undocumented). It also gives hash, sender, receiver and reference [spec].

### 2.12 Webhooks

- **How to register:** Set `callback_url` per payment (offramp, onramp or swap initiate) or per wallet (on create, or later via `PATCH /wallet/{id}`). There is **no account-level webhook URL** [docs: https://docs.onswitch.xyz/webhook.md].
- **Signing:** `x-switch-signature` is the hex HMAC-SHA256 of the raw body, keyed with the **service key**. `x-switch-timestamp` is "when the request was sent; use for optional replay windows". The timestamp is **not** part of the signed data, so a captured body and signature can be replayed with a new timestamp [docs: https://docs.onswitch.xyz/webhook.md], [inferred].
  - The repo's `docs/onswitch-spec.md` and `tests/verify-onswitch.js` describe RSA-PSS/SHA-512 with `X-Signature` and `X-SaltLength` headers. **That is wrong or stale.** The provider code and `tests/onswitch.test.js` correctly use HMAC.
- **Retries:** Return any 2xx quickly. Switch retries "up to 3 times" if it gets no acknowledgement. The backoff schedule is not documented [docs: https://docs.onswitch.xyz/webhook.md].
- **Payment payload:** The same payment object as `/payment/status`. The docs example wraps it in `{success, message, timestamp, data}` [docs: https://docs.onswitch.xyz/webhook.md]. Webhook history shows a `request` containing `event: "payment.completed"` [spec: /webhook/history example]. The `event` names are **not documented**.
- **Wallet payload:** `{address, wallet, token, decimals, type: receive|send, sender, receiver, hash, amount, asset}`. The docs example has `amount: 100000000` with `decimals: 6`. Read literally, that is a raw base-unit amount (100 USDC) [docs: https://docs.onswitch.xyz/webhook.md]. V1 treats `amount` as already human-readable (1 = $1) [V1 code: app/api/webhooks/onswitch/route.js:93-94]. **This must be confirmed (§9).** No `status` or `reference` field is documented for wallet events.
- **History and resend:** `GET /webhook/history` takes `type` (OFFRAMP, ONRAMP, SWAP, RECEIVE, SEND), `status` (SUCCESSFUL or FAILED), search and dates. Each item has `reference`, `url`, `request`, `response`, `error` and `retry_count` [spec]. `POST /webhook/resend {reference}` takes the *webhook's* own reference, not the payment's [spec].

---

## 3. Endpoint inventory

"V1?" means whether the V1 code calls it today. The `/wallet/{id}` row covers both GET and PATCH: V1 only uses PATCH.

| Method & path | Purpose | Key params | V1? |
|---|---|---|---|
| GET `/institution` | Bank / MoMo institution list | country, currency, channel | **Yes**, `app/api/banks/route.js:26` (hard-codes the base URL, ignores `ONSWITCH_BASE_URL`) |
| POST `/institution/lookup` | Account-name resolution | country, beneficiary{account_number, bank_code \| mobile_network, phone_number} | **Yes**, `app/api/banks/resolve/route.js:27` (hard-coded URL) |
| GET `/beneficiary/requirement` (alias `/requirement`) | Per-corridor beneficiary field rules | direction*, country*, currency, type, channel | No |
| POST `/beneficiary/create` | Save a beneficiary | direction, country, currency, channel, beneficiary | No |
| GET `/beneficiary/fetch` | List saved beneficiaries | filters, page, limit | No |
| POST `/compliance/aml/lookup` | AML/PEP/sanctions screen | type INDIVIDUAL / BUSINESS / CRYPTO_WALLET + fields | No |
| GET `/compliance/aml/history` | AML history | status, category, search, dates | No |
| GET `/coverage` | Corridors, channels, limits, settlement times | direction*, country, currency | No (V1 `countries.ts` *claims* to derive from it but is a static list) |
| GET `/asset` | Supported assets and per-flow flags | none | No |
| GET `/rates` | All fiat rates | direction | No |
| POST `/offramp/rate` | Offramp rate | asset, country, currency, channel | **Yes**, `fetchLiveRate` (`providers/onswitch.js:782-821`), used by `app/api/rates` |
| POST `/offramp/quote` | Offramp quote and fees | amount, country, asset, wallet, currency, channel, exact_output, developer_fee/recipient | **Yes**, `app/api/quote/route.js:31` (sends developer_fee **without** developer_recipient; ignores `fee.*`) |
| POST `/offramp/initiate` | Start payout | see §2.2 | **Yes**, `providers/onswitch.js:88-143` (does not use wallet, reason, narration, sender_name, refund_address, exact_output, static) |
| POST `/onramp/rate` | Onramp rate | asset, country, currency, channel | Wrapper only (`fetchOnrampRate`, `providers/onswitch.js:604`), no callers |
| POST `/onramp/quote` | Onramp quote | amount, country, asset, currency, channel, exact_output, developer_* | **Yes**, `app/api/onramp/quote` |
| POST `/onramp/initiate` | Start fiat collection | see §2.3 | **Yes**, `app/api/onramp/initiate/route.js:99` (sends `channel: "BLOCKCHAIN"`, which is not a valid enum value; uses a client-supplied `walletAddress`) |
| POST `/swap/quote` | Swap quote | amount, from_asset, to_asset, exact_output | No |
| POST `/swap/initiate` | Deposit-based swap | see §2.4 | **Yes**, `actions.js:520-533` (never funds the deposit address, so it does not work) |
| GET `/payment/status` (alias `/status`) | Payment status | reference \| address | **Yes**, via the legacy `/status` path (`providers/onswitch.js:438`), in reconciliation |
| POST `/payment/confirm` | Manual deposit confirmation | reference*, hash | No |
| GET `/payment/history` | Payment list | type, status, search, dates | No |
| GET `/payment/summary` | Aggregates | dates | No |
| GET `/webhook/history` | Webhook delivery log | type, status, search, dates | Wrapper only (`providers/onswitch.js:855`); appears only in the admin changelog page |
| POST `/webhook/resend` | Re-deliver webhook | reference (the webhook's own) | Wrapper only (`providers/onswitch.js:828`); no runtime caller |
| GET `/developer/fees` | Accrued fees | none | **Yes**, `app/api/admin/stats`; **404 live** |
| POST `/developer/withdraw` | Withdraw fees | asset, beneficiary.wallet_address | **Yes**, `app/api/admin/dev-fees/withdraw`; **404 live** |
| POST `/wallet/create` | Create wallet (returns private_key) | name*, callback_url | **Yes**, `actions.js:327`, `app/api/wallet`, `app/api/ghost` |
| GET `/wallets` | List wallets | name, address, page, limit | No |
| GET / PATCH `/wallet/{id}` | Read wallet (GET); update callback_url (PATCH) | callback_url (PATCH) | PATCH **yes** (`updateWalletCallbackUrl`, admin route); GET no |
| POST `/wallet/export` | Re-export private key | wallet_id | No |
| GET `/wallet/{id}/balance` | Unified balance and per-chain breakdown | none | **Yes** (balance, transfer, reconciliation) |
| POST `/wallet/transfer` | Send from unified balance to an address | wallet_id, asset, recipient, amount \| full_balance | **Yes**, `actions.js:695`, `app/api/transfer` |
| POST `/wallet/fee` | Estimate network fee | wallet_id, amount, asset | **Yes**, `app/api/transfer/fee` |
| POST `/wallet/rescue` | Recover unsupported tokens | wallet_id, blockchain, token_address, recipient | No |
| GET `/wallet/{id}/transactions` | Wallet tx list | page, limit (≤100) | **Yes**, reconciliation and webhook replay |
| GET `/wallet/{id}/transaction/{reference}` | Single wallet-tx lookup | none | **No.** V1 scans up to 3 pages instead (`providers/onswitch.js:890-924`) |
| POST `/account/identity` | (V1 assumed this was KYC) | none | Wrapper only, no callers; **404 live, not in spec** |

---

## 4. Sandbox vs live
- Same host; the key decides the environment. Sandbox simulates mainnet. Sandbox business onboarding is auto-approved, subject to PEP screening [docs: https://docs.onswitch.xyz/sandbox.md].
- The docs have no test bank accounts, magic amounts, or a way to force a status in sandbox. V1 has no sandbox key variable; there is only `ONSWITCH_API_KEY` [V1 code: src/lib/providers/onswitch.js:6-7].

## 5. Rate limits
- Not documented. A live probe showed `ratelimit-limit: 5`, `ratelimit-policy: 5;w=1`, which looks like 5 requests/second [probe].
- V1 reads `x-ratelimit-*` headers [V1 code: src/lib/providers/onswitch.js:323-334]. The API emits **`ratelimit-*` without the `x-` prefix**, so V1 only ever captures `retry-after`.
- V1 retries once on 429, and only on reads [V1 code: src/lib/providers/onswitch.js:342-350]. That is good practice.
- Reconciliation runs every 15 minutes [V1 code: app/api/cron/reconcile/route.js:5]. At 5 requests/second, a per-user balance-plus-transactions sweep will throttle quickly as the user base grows [inferred].

## 6. Idempotency
- The only client idempotency handle is `reference` (UUID) on offramp, onramp and swap initiate [spec]. V1 passes Settle's tx ID as the offramp `reference` [V1 code: src/lib/actions.js:603-606]. For swaps V1 passes a random UUID [V1 code: src/lib/providers/onswitch.js:571].
- `/wallet/transfer` and `/wallet/create` have **no** idempotency mechanism [spec]. A timed-out `/wallet/create` can leave an orphan wallet. Its private key is then lost to Settle, though it can be recovered with `/wallet/export` [inferred].

---

## 7. Custody and regulatory

| Item | Finding | Source |
|---|---|---|
| Contracting entity | **Switch Labs Ltd.**: party to the Terms, Privacy and AML Policy, under Nigerian law and the exclusive jurisdiction of Nigerian courts | [site: Terms §15] |
| Other entities | "©2026 Switch Labs Inc." and "Switch Global Inc. (FinCEN Reg. No.: 31000328302563), is a financial services aggregator. Payment services are provided by licensed financial institutions and banking partners." | [site: footer] |
| Nigerian licences | **None claimed.** There is no SEC (VASP/DAX) registration, no CBN PSSP/PSP/IMTO licence and no CAC RC number on the site or docs. The AML policy cites the MLPPA 2022, CBN AML/CFT/CPF Regs 2023 and the NFIU | [site] |
| FinCEN MSB | Claimed only. I could not verify the number through web search; check it on the FinCEN MSB registrant search | [site], [probe: web search] |
| Payment rails | Onramp collections land in a Safehaven MFB account named "Switchlabsltd Checkout", so Switch uses a licensed partner bank | [spec: /onramp/initiate example] |
| Custody of user funds | Switch says "non-custodial; you own your keys". The private key goes to the developer, while Switch keeps the ability to sign and to export the key. **V1 stores the keys encrypted with `ENCRYPTION_KEY`**, so Settle has key control | [docs: https://docs.onswitch.xyz/changelog.md], [V1 code: src/lib/actions.js:333-334] |
| End-user KYC | The platform's responsibility; Switch does KYB on the platform only | [site: AML Policy §5] |
| Platform model | "Use the Service to conduct transactions on behalf of another merchant or business without Switch's prior written approval" is prohibited. Settlement is defined as payout to the *Merchant's* bank account | [site: Terms §1, §4] |
| Switch's rights | Switch may "delay, suspend, reject, or reverse any Transaction" for compliance or risk reasons. Liability is capped at fees earned from your account in the past 6 months. Switch keeps records for at least 6 years | [site: Terms §9, §14; AML §7] |
| Prohibited persons | PEPs, sanctioned parties and FATF-blacklisted jurisdictions | [site: AML Policy §6] |
| Nigerian context | CBN stablecoin rules effective 2025-11-05 require a Nigerian entity with a Class 2 Foreign Currency Issuer Licence to *issue* dollar stablecoins. Payments and remittance uses need CBN authorisation separate from an SEC licence. This affects Switch's and Settle's status, not USDC issuance | [web: https://unchainedcrypto.com/nigerias-central-bank-now-requires-offshore-stablecoin-issuers-to-license-locally/], [web: https://www.financemagnates.com/cryptocurrency/regulation/nigeria-erects-strict-stablecoin-wall-demanding-11m-local-subsidiaries-for-us-dollar-tokens/] |

**What this means for V2 [inferred].** If V2 wants "Settle never holds money", it must **not store the private keys**. One option is to discard the key at creation and rely on `/wallet/export` for recovery. That still leaves Settle able to move funds through the service key, so "custody" is really about **who controls the service key**. Settle should get a written statement from Switch on who the legal custodian is. It should also take legal advice on whether Settle's model needs its own SEC/CBN registration in Nigeria, independent of Switch.

---

## 8. How V1 uses OnSwitch, and its fragile patterns

### 8.1 Flows today
- **Signup:** `/wallet/create` (named "Wallet for {username}", with a callback URL) runs during `joinUser`. Settle stores `wallet_id`, all addresses and the **encrypted private key** [V1 code: src/lib/actions.js:320-361]. If creation fails, signup continues with no wallet. `retryWalletProvisioning` exists for that case [V1 code: src/lib/actions.js:999-1033].
- **Incoming money:** Detected by wallet webhooks of type `receive`. They are matched to payment sessions and the DB balance is credited through `credit_balance_with_tx` [V1 code: app/api/webhooks/onswitch/route.js:89-560]. 15-minute reconciliation re-checks balances and transactions [V1 code: src/lib/reconciliation.js].
- **Cash-out ("settlement"):**
  1. Check the live balance.
  2. Debit the DB.
  3. `/offramp/initiate` with `developer_fee` 0.8% to the Settle fee wallet.
  4. Insert the tx row.
  5. `/wallet/transfer` to the deposit address, with one retry on "maintenance".
  6. Webhook drives the final status. On FAILED, REVERSED, BLOCKED or CANCELLED the DB balance is re-credited.
  
  Sources: [V1 code: src/lib/actions.js:549-760; app/api/webhooks/onswitch/route.js:911-935].
- **Onramp:** `/onramp/initiate` to a client-supplied address. The DB is credited on COMPLETED. A 15-minute heuristic stops the later wallet webhook from double-crediting [V1 code: app/api/onramp/initiate/route.js:19-108; app/api/webhooks/onswitch/route.js:391-410, 767-800].
- **Ghost wallets:** Wallets with no user attached. A deposit triggers an automatic offramp plus transfer inside the webhook handler [V1 code: app/api/webhooks/onswitch/route.js:280-360].

### 8.2 Problems to design out in V2
1. **Two-step offramp funding.** Initiate, then transfer to the deposit address, creates the race windows that V1's comments describe. `/offramp/initiate` with `wallet: <wallet_id>` funds directly [spec] [V1 code: src/lib/actions.js:603-760].
2. **Re-crediting on transfer error without checking.** `initiateWalletTransfer` turns timeouts and network errors into `success:false` [V1 code: src/lib/providers/onswitch.js:485-488]. The caller then re-credits the DB [V1 code: src/lib/actions.js:727-729] while the transfer may already have gone through. V2 should treat an unknown result as unknown, then confirm with `/wallet/{id}/transaction/{ref}`, `/payment/status` or the webhook.
3. **Broken multi-chain swaps.** Swaps are never funded, and a fixed 5-second sleep stands in for confirmation [V1 code: src/lib/actions.js:518-545]. The unified balance makes this step unnecessary.
4. **Wallet-webhook amount units.** V1 treats `amount` as human-readable. The docs example implies raw units scaled by `decimals` [V1 code: app/api/webhooks/onswitch/route.js:93-94] vs [docs: https://docs.onswitch.xyz/webhook.md]. This could mis-credit by up to 10^6. Confirm it with OnSwitch.
5. **Heuristic dedupe.** Missing hashes fall back to "same sender and amount within 2 minutes". Onramp versus wallet credit uses "any settled onramp in 15 minutes" [V1 code: app/api/webhooks/onswitch/route.js:365-410]. Both can drop legitimate deposits or let duplicates through. Using `beneficiary.wallet` for onramp and keying on the payment `reference` and the tx `hash` removes the need for these guesses.
6. **Replay window.** V1 rejects webhooks whose `x-switch-timestamp` is more than 5 minutes old [V1 code: app/api/webhooks/onswitch/route.js:64-82]. If Switch reuses the original timestamp on retries or on `/webhook/resend`, V1 rejects legitimate re-deliveries. The timestamp is unsigned, so the check gives no real replay protection either. V2 should dedupe on payment `reference` plus status, or on wallet `hash`.
7. **Dead endpoints.** `/developer/fees`, `/developer/withdraw` and `/account/identity` all return 404 [probe]. V1 also calls the legacy `/status` path.
8. **Invalid `channel: "BLOCKCHAIN"`** on onramp rate, quote and initiate. The valid values are BANK and MOBILEMONEY [V1 code: src/lib/providers/onswitch.js:616, 656, 708] [spec].
9. **Quote route mismatch.** `/api/quote` sends `developer_fee` without `developer_recipient` and reports Settle's env percentage as "fee". It ignores Switch's `fee.platform` and `fee.total`, so users never see the full fee [V1 code: app/api/quote/route.js:37-60].
10. **Placeholder holder name.** V1 sends `holder_name: "Settle User"` when the bank account name is unknown [V1 code: src/lib/constants.ts:112]. It never sends `reason`, `narration` or `sender_name`, and never sets `refund_address`. Where a failed offramp deposit is refunded is therefore undefined.
11. **Hard-coded base URL** in the banks and resolve routes [V1 code: app/api/banks/route.js:26, app/api/banks/resolve/route.js:27].
12. **Mostly-dead callbacks and status checks.** The webhook path exists, but reconciliation and the 15-minute cron do much of the work. `/payment/status` and `/wallet/{id}/transactions` are polled per user. At about 5 requests/second this throttles [V1 code: src/lib/reconciliation.js:224, 359, 412]. V1 also cannot read the rate-limit headers (§5).
13. **Stale docs and tests.** `docs/onswitch-spec.md` and `tests/verify-onswitch.js` describe RSA-PSS signing. `docs/onswitch-api.md` lists dead paths and 40 countries.
14. **Onramp destination comes from the client.** `walletAddress` is taken from the request body [V1 code: app/api/onramp/initiate/route.js:19-24]. Combined with the auth gap already known in V1, a caller can direct onramp proceeds to any address.

### 8.3 Environment variable names (no values)
`ONSWITCH_API_KEY`, `ONSWITCH_BASE_URL`, `SETTLE_FEE_PERCENT`, `SETTLE_FEE_WALLET_EVM`, `SETTLE_FEE_WALLET_SOLANA`, `ENCRYPTION_KEY` (encrypts the wallet private keys), `PRODUCTION_URL` / `NEXT_PUBLIC_APP_URL` (used to build the callback URL), `ONSWITCH_PUBLIC_KEY` (only in the stale RSA test).

---

## 9. Gaps and open questions for OnSwitch

**Custody, legal and commercial**
1. Who is the legal custodian of funds in a Switch "non-custodial" wallet created by a platform for its end users? Does Switch keep a copy of the key, and can it move funds without the developer? Can a platform **opt out of receiving `private_key`**? Is there a key-less, or MPC, variant?
2. Do the Terms permit one wallet per end user and offramps to end users' own bank accounts? Terms §4 prohibits transacting "on behalf of another merchant or business" without written approval. We need that approval in writing.
3. What are Switch Labs Ltd's Nigerian authorisations: SEC registration (DAX/VASP), CBN PSSP/PSP, CAC RC number? Who is the licensed partner bank (Safehaven MFB)? Can you share proof of the FinCEN MSB registration?
4. For an end-user platform, what KYC and CDD level does Switch require (BVN, NIN, tiers)? Will a KYC/IDENTITY API ship? The `ComplianceType` enum already includes KYC. Does Switch run AML or sanctions checks on *payout beneficiaries* automatically?
5. Pricing: what are the platform fee schedules for offramp, onramp, swap and wallet transfers on the NG corridor? Are there volume tiers? Is `fee_inclusive` always true?
6. Is `developer_fee` supported on `/wallet/transfer`? Is there a cap? Are `/developer/fees` and `/developer/withdraw` permanently removed? How do we audit fees paid out automatically?

**Money movement correctness**

7. Wallet webhook `amount`: is it base units (scale by `decimals`) or human units? The docs example and V1's behaviour disagree.
8. Idempotency: is a duplicate `reference` on initiate rejected, and with what error? Can `/wallet/transfer` accept a client `reference` or an idempotency key? What happens if a transfer request times out?
9. When an offramp is FAILED or REVERSED *after* the deposit, where do the funds go if `refund_address` is not set? When funded via `wallet`, do they go back into the wallet automatically? How long does that take?
10. Is the rate locked at initiate time for the whole 30-minute deposit window? Can a quote be bound to an initiate?
11. With `wallet` funding of an offramp, is the debit atomic with payment creation? Which statuses and webhooks fire? Is a separate wallet `send` webhook emitted?
12. Are transfers between two Switch wallets internal ledger moves (instant, free) or always on-chain?
13. What does `asset` mean in `/wallet/transfer`: the source asset or the destination asset? The response example shows a `base:usdc` input and an `arbitrum:usdc` output.
14. Does a wallet support Tron addresses? `tron:usdt` is a listed asset but no TRON address is returned.
15. How long do SCHEDULED payments (liquidity) and BLOCKED payments (compliance) take to resolve? Can a BLOCKED payment be released, and how will we be told why?

**Webhooks and operations**

16. Full list of webhook `event` names and statuses. Are SUCCESS and CANCELLED still emitted? What is the retry backoff timing? On retries and `/webhook/resend`, is `x-switch-timestamp` new or the original?
17. Can webhooks be signed with a dedicated secret instead of the service key? Today, rotating the key also breaks webhook verification. Can the timestamp be included in the signed payload?
18. Is there an account-level default `callback_url`, or must it be set per wallet and per payment?
19. What are the documented rate limits per key and per endpoint? Can they be raised for a platform with many wallets?
20. Sandbox: test bank accounts, ways to force each status, and sandbox webhook behaviour.
21. Uptime and SLA, maintenance notifications, and a status page. V1 has seen "maintanence" errors on `/wallet/transfer`.
22. Persistent, static NGN **virtual accounts** per end user for onramp. The Terms mention virtual accounts, but only 30-minute dynamic accounts are documented.
23. Do NG BANK payout limits ($1–$100k per transaction) also have daily or monthly caps per beneficiary or per platform?
24. Is the checkout widget or any SDK available to us? None is public.

---

## 10. Settle's OnSwitch playbook (first-hand review, 2026-11-16)

I read all 57 documentation pages from `llms.txt` and every operation in `openapi.json` (37 operations). The sections above match the docs. This section maps each capability to what Settle V2 does with it. Items marked **ask** depend on an answer from §9.

### Getting paid (Core)
| Settle moment | OnSwitch mechanism |
|---|---|
| Payer sends USDC/USDT on a supported chain | The user's wallet address: one EVM address for 15 chains plus one Solana address. A `receive` wallet webhook arrives with **raw units**: divide `amount` by 10^`decimals`. Credit on `hash` + `wallet` + `type`; use `GET /wallet/{id}/transactions` as the backstop. |
| Payer only has **Tron USDT**, the most common case in Nigeria | Wallets have no Tron address. Instead, `POST /swap/initiate` from `tron:usdt` to `base:usdc` with `beneficiary: {wallet: <user wallet id>}` produces a Tron deposit address that lands in the user's unified balance. Pass our own `reference` and a `callback_url`. The address is single-use for 30 minutes. **Ask:** is there a static version, and is there a swap fee? |
| Payer pays in **local fiat**: NGN bank transfer, GHS/KES mobile money, and 11 more currencies | `POST /onramp/initiate` with `beneficiary: {wallet: <user wallet id>}`. Returns a 30-minute bank account (NG) or a mobile-money prompt (`payer` required). This turns the payment page into "pay by bank transfer" for African payers who have no stablecoins. It is the largest unused capability. `developer_fee` applies. |
| Payer's wallet looks risky | `POST /compliance/aml/lookup {type: CRYPTO_WALLET}` on the incoming `sender`. Run it asynchronously and hold the credit only on REJECTED or REVIEW. |

### Cash-out (Core)
- **One call:** `POST /offramp/initiate` with:
  - `wallet: <user wallet id>`, which funds the payout from the wallet; no separate transfer
  - `beneficiary: {id}`, the user's saved, verified bank (see below)
  - `reference: <our cash-out id>`
  - `callback_url`
  - `developer_fee`, `developer_recipient`: Settle's fee from the admin console
  - `sender_name: "Settle"`
  - `narration: "Settle cash-out <serial>"`
  - `reason: SERVICE_CHARGES` (or as configured)
  - `refund_address: <user wallet EVM address>`
- **"Get exactly ₦100,000":** `exact_output: true`.
- **Quote first:** `POST /offramp/quote`, with the same payload and `wallet`, gives the rate and fee to show the user. There is no quote ID to lock against. Settle stores the quote it showed and, if the initiate response's `rate` or `destination.amount` differs beyond tolerance, tells the user before money moves. **Ask:** is the rate held until the payout?
- **Bank setup at sign-up:**
  - `POST /institution/lookup` resolves the verified account name.
  - `POST /beneficiary/create` saves the account once and Settle stores the `id`.
  - `GET /beneficiary/requirement` drives form fields per country, so other countries need no new code.
- **Statuses to model:** AWAITING_DEPOSIT, PROCESSING, COMPLETED, FAILED, REVERSED, SCHEDULED ("taking longer than usual, your money is safe"), BLOCKED (goes to the admin queue, never shown raw).
- **Auto cash-out (later, flag):** `static: true` gives a reusable deposit address tied to the user's bank. Anything sent to it arrives as naira automatically. **Ask:** which chains support `static` beyond Solana?

### Sends between Settle users (People)
- `POST /wallet/transfer` to the recipient's wallet address. It is on-chain, costs a network fee paid in stablecoin (`POST /wallet/fee` estimates it, from about $0.05), and has no `reference`, no idempotency and no developer fee.
- **Required handling:**
  - write the send intent to our outbox first
  - after a timeout, treat it as *unknown*, never failed
  - resolve it from the `send` webhook or `GET /wallet/{id}/transactions`
  - never credit back until OnSwitch confirms the transfer failed
- **Ask:** do wallet-to-wallet transfers between Switch wallets settle internally, with no fee? Can a reference be added?
- A Settle send fee would need a second transfer, so V2 launches sends **free** and absorbs the network fee unless the admin sets otherwise.

### Reliability and reconciliation
- Every initiate carries **our** UUID `reference`. To recover, use `GET /payment/status?reference=` (or `?address=`).
- **Missed webhooks:**
  - `GET /webhook/history?status=FAILED` lists them
  - `POST /webhook/resend {reference}` redelivers one (it takes the *webhook's* reference)
  - `POST /payment/confirm {reference, hash}` handles deposits OnSwitch didn't detect
- **Proving the ledger:**
  - `GET /wallet/{id}/balance` for each user's live balance, with a per-chain breakdown
  - `GET /payment/history` and `GET /payment/summary` for platform totals and `fee_collected`
- **Wrong tokens sent:** `POST /wallet/rescue` is an admin action that returns unsupported tokens.
- **Supported countries, assets and limits:** `GET /coverage`, `GET /asset` and `GET /rates` feed the admin console and the app, so nothing about corridors is hard-coded.

### Webhook security
- HMAC-SHA256 over the raw body, keyed with the **service key**.
- **Consequences:**
  - Rotating the key also rotates webhook verification, so verify against both the current and the previous key during rotation.
  - The timestamp isn't signed, so replay protection comes from our own idempotency on `reference`, `hash` and `type`, not from the timestamp.
- Up to 3 retries. Acknowledge with 2xx immediately, write to the inbox table, and process in the worker.

### Documentation inconsistencies to raise with OnSwitch
- The status enum in the spec lists 4 values; the webhook page lists 7.
- The offramp quote response differs between the guide (expiry/settlement/fee) and the spec (a payment object).
- `static` is described generally but announced for Solana only.
- The GHS example status is misspelt `AWAITIGH_DEPOSIT`.
- `/developer/fees` and `/developer/withdraw` are still in the spec, although fees are auto-paid since 2026-03-10.
- Stellar USDC is announced but absent from the asset enum.
- Celo appears in the stablecoins table but not in the wallet chain list.

---

## 11. Verified against the live API (2026-11-16)

**Method:** read-only calls with the key in `.env.local`. It turned out to be the **production** account: 434 wallets, not marked sandbox, with webhooks pointing at www.settleme.cash. No create, initiate, transfer, export or lookup-with-PII calls were made. Raw responses are kept outside the repo. **Where this section conflicts with §0–§10, this section wins.**

### Where reality contradicts the docs
| Claim (docs, or my earlier reading) | What the API actually returned |
|---|---|
| Wallet webhook `amount` is in raw units (docs example `100000000`, decimals 6) | **Human-readable.** 295 real wallet webhooks, decimals 6 and 18, maximum amount 2000, none at or above 100,000. V1's interpretation is correct; the docs example is wrong. |
| Payment webhooks are wrapped in `{success, message, data}` with an `event` name | **No wrapper, no `event`.** The body is the bare payment object, with `status` the only discriminator. |
| `GET /payment/status` returns a payment | Returns **"Payment not found" for every real reference in this account's own webhook history** (offramp, onramp, reversed). It can't be used for recovery until OnSwitch explains why. |
| `GET /payment/history` lists payments | **Empty** (total 0) despite 486 payment webhooks. `payment/summary` is all zeros. These can't be used for reconciliation. |
| `GET /wallet/{id}/transactions` lists wallet transactions | **"API access is unavailable on the Free plan"** (400). **The account is on OnSwitch's Free plan.** V1's reconciliation relies on this endpoint. |
| AML lookup is available | **"Access key not enabled for COMPLIANCE"** (403). It has to be enabled per key. |
| Wallet `balance` is the unified stablecoin balance | `balance` **adds raw quantities of different tokens, including SOL and ETH** (0.0635 USDC/USDT + 0.0117 SOL + 0.0007 ETH = 0.0759). `balance_in_usd` **includes native gas tokens**: $2.07, of which only $0.06 is stablecoin. The breakdown lists 28 assets. Settle must compute balance as the sum of USDC/USDT entries only. V1 shows `balance_in_usd`, which overstates balances. |
| Webhooks retry up to 3 times | `retry_count` is 1 on all 781 deliveries. No retry was observed, including on the 4 failed deliveries, which were never redelivered. |
| `/developer/fees` | 404, confirmed. |
| Wallets on 16 chains, including Avalanche | Wallet addresses cover 16 networks including Avalanche, but `/asset` marks `avalanche:usdc` and `avalanche:usdt` as **not** wallet-supported. `tron:usdt` is supported for offramp, onramp and swap, but not wallet, confirmed. |
| Coverage: 21 offramp countries (docs) | Offramp covers 20 countries; **Togo** (not in the docs) is included. Onramp covers 18 countries, including **Egypt and Botswana**, which aren't documented. Rates include MAD and EGP. |

### Confirmed as documented
- Rate limit: headers `ratelimit-limit: 5`, `ratelimit-policy: 5;w=1`, i.e. 5 requests/second (standard `ratelimit-*` names, not `x-ratelimit-*`). Every call takes **about 1.0–1.7 s**, so quotes must be fetched before the user taps Cash out, not on tap.
- Developer fee works and is paid automatically. Example: $0.02 on a $4 offramp (0.5%), visible as `developer_fee {amount, amount_usd, currency, network, recipient}`. The NGN destination's `amount_usd` is $3.98, so the fee comes out of the payout.
- Offramp statuses seen in reality over 7 months: AWAITING_DEPOSIT (227), PROCESSING (129), COMPLETED (129), REVERSED (1). FAILED, SCHEDULED and BLOCKED were never seen.
- `meta` fills progressively: empty → `{hash, explorer_url}` once the deposit lands on-chain → plus `{sender, session_id}` once the bank pays.
- Beneficiary requirements return `regex`, `hint` and `option[]` per field (more than the spec documents). NG offramp lists 367 institutions; bank codes are 6-digit NIP codes (e.g. GTBank `000013`).
- Wallet webhooks carry a `blockchain` field (undocumented) in most payloads. Three early payloads had no `wallet` field.
- Webhook history keeps the full request, our response and the signature for every delivery. It is the most reliable record OnSwitch exposes.

### What production has done (Apr 8 – Nov 7, 2026)
- 451 offramp webhooks (3 failed), 30 onramp, 2 swap, 141 wallet receives, 153 wallet sends.
- **4 failed deliveries, never redelivered:**
  - 2× "Webhook signature verification failed" (May 25 and 26): Settle rejected genuine OnSwitch webhooks
  - 1× "Transaction not found"
  - 1× "missing reference"
- 39 deliveries went to a Vercel preview URL (`settle-nu-three.vercel.app`), not production.
- **No webhooks at all since Nov 7**, though wallets were created today. Either nothing happened or delivery stopped. Worth checking.

### Consequences for V2
1. Settle's own database is the only dependable record of payments. OnSwitch's status, history and summary endpoints return nothing for this account. Reconciliation relies on **webhook history** plus **per-wallet balances**.
2. Balance = Σ breakdown where the asset is USDC or USDT (or `wallet_supported` stablecoins per `/asset`). Never use `balance` or `balance_in_usd`.
3. Missed or failed webhooks are recovered by polling `GET /webhook/history?status=FAILED` and replaying through our own handler. Never rely on OnSwitch retrying.
4. Plan upgrade (paid tier) and COMPLIANCE enablement are prerequisites. Ask OnSwitch what each plan unlocks.
5. Interactions that create or move anything (wallet create, offramp/onramp/swap initiate, wallet-funded offramp, transfer) can only be verified with a **sandbox key**. None was available, so those flows remain unverified.

---

## 12. Verified in the OnSwitch sandbox (2026-11-16)

Sandbox key supplied by the founder; it is stored only in the session scratchpad. All payments were sandbox, and test data was fictional ("Chidi Okafor", account 0123456789).

### How the account is partitioned (important)
- **Wallets and webhook history are account-wide.** The sandbox key lists the same 434 live wallets (`is_sandbox: false`) and the same webhook history as every other key.
- **Payments are per key.** `payment/status` and `payment/history` only see payments created by the calling key. That is why status returned "not found" for production references in §11. **The `.env.local` key is not production's key**: it is a different `sandbox_` key, and production runs on another key.
- **Risk:** a sandbox key can *see*, and possibly act on, live wallets. V2 must keep live and sandbox in separate OnSwitch accounts, or get OnSwitch to confirm that sandbox keys can't move live wallets. **Ask OnSwitch.**

### Results
| Test | Result |
|---|---|
| `POST /wallet/create` (sandbox) | **"Wallet not supported for sandbox environment."** No wallet flow can be tested in sandbox: wallet-funded offramp, onramp to a wallet, transfers, balances. |
| `callback_url: https://example.com/...` | Rejected: "Callback URL must be a valid HTTPS URL". The URL is validated, likely by reachability. |
| Holder name "Sandbox Test" | Rejected: names "should not contain crypto related terms". The filter is strict; Settle must pass the bank-verified legal name. |
| `POST /institution/lookup` (fake account) | 400 "Failed to lookup bank account" after **8.6 s**. Slow, so it must run asynchronously in sign-up UX. |
| `POST /beneficiary/create` | Works and returns an `id`. **No name verification**: a fake account was accepted. Settle must verify with `/institution/lookup` first. |
| `POST /offramp/initiate` with our `reference` | Works. Response includes `developer_fee {amount: 0.04 …}` on $5 at 0.8%, i.e. **the fee is shown on initiate, not on quote**. |
| **Same `reference` again** | **400 "Payment reference … already exists."** Our reference is a real idempotency key for offramp/onramp. On retry after a timeout: initiate again; if "already exists", fetch `payment/status?reference=`. |
| No `reference` | Accepted; OnSwitch generates one. V2 must always send its own. |
| Invalid `reason` ("NOT_A_REASON") | **Accepted, no validation**, and took **41 s**. Validate reasons ourselves against our own list. |
| `exact_output: true`, ₦100,000 | Works: deposit 70.584731 USDC. |
| `static: true` (Base and Solana) | **Fails:** "A conflicting deposit address was generated". Not usable in sandbox. Auto-cash-out stays unverified. |
| `POST /onramp/initiate` (NGN) | Returns a dynamic bank account ("Switch Checkout", 30-minute `expires_at`) and creates a beneficiary record automatically. |
| `POST /payment/confirm` | Returns PROCESSING, but the status stays AWAITING_DEPOSIT (OnSwitch re-checks for a real deposit). A hash wasn't required for offramp, contrary to the docs. A second confirm gives **"DUPLICATE_REQUEST_EXISTS"**. Completion can't be simulated in sandbox. |
| Quotes | Work. **No fee breakdown**: the developer fee is folded into `rate` (1416.74 → 1405.37 at 0.8%). TTL 5 minutes. Minimum 1 USDC. |
| `POST /swap/quote` | **Broken in sandbox:** `tron:usdt→base:usdc` and `tron:usdt→bsc:usdt` give "Blockchain type not found for address"; `base:usdc→solana:usdc` gives "No swap route available". The Tron path is unverified. |
| Webhooks to a URL returning 500 | Delivered once at initiate (AWAITING_DEPOSIT), marked FAILED, **never retried** (`retry_count` stays 1). Confirm events sent no webhook. |
| Webhook signature | `x-switch-signature` = HMAC-SHA256(service key, **compact JSON body**). Verified for the offramp webhook. For onramp the re-serialized body didn't match, so V2 must verify over the **raw request bytes**, never re-serialized JSON. |

### What still needs real money (live, tiny amounts, founder's approval)
The wallet lifecycle needs live testing, each step with about $1–2:
- create a wallet
- receive into it
- cash out funded from the wallet
- transfer between two wallets (internal or on-chain? what fee?)
- collect into the wallet
- the Tron USDT swap into the wallet
- auto-cash-out with `static`

---

## 13. Verified with production's live key (2026-11-16, read and quote only)

- **This is production's key.** It sees 227 payments (Apr–Nov 2026): 120 offramps COMPLETED, 91 offramps AWAITING_DEPOSIT (expired), 8 onramps COMPLETED, 6 onramps expired, 2 swaps expired. `/payment/summary`: $6,464.56 volume, 128 payments, $26.55 fees collected. No payment has ever been FAILED, SCHEDULED or BLOCKED.
- **Latency** is about 0.63 s per call with the live key, against 1–1.7 s with the sandbox key.
- **Still blocked on live:**
  - `/wallet/{id}/transactions`: "Free plan"
  - AML: "not enabled for COMPLIANCE"
  - `/developer/fees`: 404
- **Swap from Tron fails on live too** ("Blockchain type not found for address"). Tron USDT can't be routed into a wallet today. Ask OnSwitch.
- **Network fee** for a wallet transfer of 1 USDC (Base or Solana): `estimated_fee: 0.05` USD.
- **The status API is the truth, not webhooks.** Comparing all 227 payments with the final webhook received:
  - 2 offramps ($50, $39, Sep 2026) completed with **no COMPLETED webhook**. The last webhook was PROCESSING.
  - 1 offramp ($1, Jun 2026) received **REVERSED** by webhook but is **COMPLETED** in the API.
  - 1 offramp ($4.78, Jun 2026) received **COMPLETED** by webhook but is **AWAITING_DEPOSIT** in the API.

  V2 rule: treat webhooks as a hint, confirm with `GET /payment/status`, and poll every non-terminal payment until it's final.
- **The developer fee recipient changed over time.** Completed fees went to `0x52d3…d3e4` and `9HAMdn…FvJG` (Apr–Jun, $12.62), then `0xe3Ff…d1a7` and `Fn9wpA…nCUn` (Jul–Nov, $13.93). `0xa067…FAd6` and `6TGmRi…82Ev` appeared on payments that never completed. The founder should confirm Settle controls all of these. In V2 the fee recipient is admin configuration and audit-logged.
- **The money-moving wallet lifecycle was not executed by Claude.** It is scripted in `docs/v2/onswitch-live-checks/run.mjs` for the founder to run.

---

## 14. Answered from production history instead of paid tests (2026-11-16)

The founder has no budget for live test transfers. These answers come from 7 months of real production activity: 781 webhooks and 227 payments, read-only.

| Question the paid test was for | Answer from production |
|---|---|
| Are wallet transfers on-chain? | **Yes, always.** All 153 wallet `send` events carry an on-chain hash. Transfers between two Settle wallets also show as an on-chain `send` plus a `receive` (8 cases). There is no internal ledger move. |
| Network fee | `/wallet/fee` quotes $0.05 per transfer (Base or Solana, live). |
| Can a wallet fund a cash-out? | V1 funded 61 cash-outs by transferring from the user's wallet to the cash-out's deposit address. The asset was always the same and the amount always exactly equal (61/61). The newer one-call `wallet` field on `/offramp/initiate` remains **unverified**; V2 keeps the proven two-step path as a fallback behind a flag. |
| How fast is a cash-out really? | From the wallet send to the cash-out COMPLETED: **median 6.8 s, p90 10 s**, worst 51 min. From the bank leg (PROCESSING) to COMPLETED: **median 3.7 s, p90 7.6 s**, worst 22 min. The docs say "30–120 seconds"; reality is faster. The UI promise "in seconds" is true; design the "taking longer than usual" state for the 10 s–25 min tail. |
| Do cash-outs fail? | Never FAILED, SCHEDULED or BLOCKED in 227 payments. One REVERSED by webhook, which the API now says is COMPLETED (§13). Failure UX is still required, but rare. |
| Collections into a wallet, static addresses, Tron swaps | **Not answerable from history.** 14 onramps went to external addresses, not wallet ids; no static addresses were used; the 2 swaps expired unfunded. These stay unverified. Ask OnSwitch (or for test credit). |

**Other outgoing transfers.** 92 wallet sends didn't fund a cash-out:
- 68 sends totalling **$1,628.00** went from 3 Settle wallets to one external Solana address (`3RY3ng…FLZJ`), Apr 25 – Nov 7, 2026. Only 2 were followed by a cash-out. This is likely users withdrawing to their own exchange address, but the founder should confirm.
- The rest are small amounts to 11 other addresses, including `0xa067…fad6`, which also appears as a developer-fee recipient (§13).
