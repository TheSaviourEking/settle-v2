# OnSwitch: how it actually operates, and what Settle could build itself

*2026-11-16. Based on:*
- *read-only API calls with the sandbox and live keys*
- *7 months of production webhooks and payments*
- *public on-chain records on Base*

*Raw evidence and the endpoint-level map are in [onswitch-capabilities.md](onswitch-capabilities.md). This is not legal advice; the regulatory points need a Nigerian fintech lawyer.*

## 1. What OnSwitch is, mechanically

OnSwitch is four things behind one API:

| Layer | How it works (evidence) |
|---|---|
| **Wallets** | Each "wallet" is a normal key-pair account (EOA) **upgraded with EIP-7702**. On Base, the code is the delegation designator `0xef0100` followed by the delegate `0x6640c1cc…`, whose source is unverified. Sends are **ERC-4337 UserOperations** through EntryPoint v0.6 (`0x5FF137D4…2789`), submitted by a relayer. A paymaster (`0xdeaa49b1…`) pays the gas, and the user's wallet pays the fee **in USDC** to `0xbeb44c…`. Real fees seen: **$0.065 and $0.18**, while `/wallet/fee` estimates $0.05. The same EVM address works on every EVM chain because it is one key. Solana is a separate key pair. The "unified balance" is OnSwitch's off-chain aggregation plus cross-chain routing. |
| **Conversion (liquidity)** | Each cash-out gets a single-use deposit address that is valid for 30 minutes. Once stablecoins land there, OnSwitch pays naira from a **pre-funded float**. Evidence for the float: the "SCHEDULED: delayed due to liquidity constraints" status, and a bank leg with a median of 3.7 s. Pricing is a spread built into the rate (buy ₦1,428.85 against sell ₦1,416.74, about 0.85%) plus a settlement fee. Only stablecoins are supported: ETH, BTC, SOL, BNB, TRX, POL and WETH quotes are all refused, and Tron swaps fail. |
| **Naira rails** | Payouts use instant NIP transfers: 6-digit NIP bank codes, and a `session_id` on completion. Collections use single-use virtual accounts at a partner microfinance bank; the docs example is Safe Haven MFB, "Switchlabsltd Checkout". |
| **Compliance** | KYB on the business only. **No end-user KYC.** An AML-screening module exists but isn't enabled on our keys. No Nigerian licence is publicly claimed; a FinCEN registration for a US entity is claimed but unverified. |

**Infrastructure and maturity signals:**
- **Hosting:** the API runs on Railway (`smfa5w0s.up.railway.app`, `server: railway-hikari`) and the docs on Mintlify. Sandbox and live share one host and one account namespace: sandbox keys can see live wallets and webhooks.
- **Plan gating:** Settle is on a "Free plan", which blocks wallet transaction history.
- **Unreliable delivery and records:**
  - webhooks are never retried
  - status and webhooks disagree on 4 of 227 payments
  - the docs differ from reality in several places (amount units, payload wrapper, status lists, fee breakdown)

## 2. What this means for custody (sharper than before)

- **Key equals account.** With EIP-7702, the private key *is* the account; whoever holds it has full control. **Settle holds every user's key** in V1's database. OnSwitch signs UserOperations server-side, and §2a confirms it holds the key too: every send carries a signature from the wallet's own key, and our requests never include one.
- **That has a hidden upside.** Because Settle has the keys, Settle can recover every user's funds **without OnSwitch**: sign directly, or run its own relayer. The counterparty risk is lower than it looks.
- **It also strengthens the conclusion that Settle is, in practice, a custodian today.** The lawyer question is no longer "might we be?" but "what registration does a custodian of this kind need?"

## 2a. Wallet contract audit: who can move a user's money (verified 2026-11-16)

*Method, all read-only:*
- *Pulled the bytecode from Base, disassembled it, and looked up its function selectors.*
- *Called the contracts' public getters.*
- *Simulated `validateUserOp` with `eth_call` against 6 real production sends, at the block each was mined, with each signature swapped in turn for a valid signature from a throwaway key.*

*Nothing was broadcast, and no user key was touched. Scripts and output are in the session scratchpad (`contract/`).*

**The contracts:**

| Contract | What it is | Can it change? |
|---|---|---|
| Wallet delegate `0x6640c1cccaf07dbe765ec05e294fe427cc92831c` | A 4,622-byte smart-account implementation: `VERSION` "2.0.0", Solidity 0.8.17, EntryPoint v0.6 hard-coded. It has `execute`, `executeBatch`, `validateUserOp`, `isValidSignature` and deposit management. Its error names (`CallerIsNotEntryPointOrSelf`, `WrongBatchProvided`) are from Biconomy's account code. | **No.** It has no storage writes or reads, no `DELEGATECALL` and no `SELFDESTRUCT`. It is stateless and can't be upgraded, so it can't be swapped out from under users. |
| Validator `0x82eace5d23ef8fc5e825a05e8eacd908289ee4dc`, hard-coded in the delegate | Checks OnSwitch's co-signature. `getVerifyingSigner()` = `0x5e028b8ce6397e8a81f94d80931ee02a8a854cdd`, an address that has never sent a transaction of its own. | **No.** `owner()` = 0 (ownership renounced) and `mode()` = 0, so nobody can change the co-signer. |
| Fallback handler `0xe62c6a945450d272a40d62d36ec107013e5ad985` | NFT receiver hooks only. | Stateless. |

The signature format names a "Multichain PassKeys Ownership Registry Module" (`0xba418fa6…`), but the delegate **ignores that field**: swapping in `0xdead` still validated. There is therefore no way to inject a different validator.

**Every OnSwitch send needs two signatures:**
1. **The wallet's own key** signs a Merkle root of the operations plus a validity window. Recovered on all 6 sends: the signer is the wallet's own address.
2. **OnSwitch's co-signer** `0x5e028b…` signs the UserOperation hash. Recovered on all 6 sends.

In simulation, replacing either signature with a valid signature from any other key fails validation.

**Who can actually move a user's money:**
- **OnSwitch, on its own.** V1's `/wallet/transfer` request contains only `wallet_id`, `asset`, `recipient` and `amount`, with no key and no signature. So OnSwitch's servers hold every user's private key and produce both signatures themselves.
- **Settle, on its own, without OnSwitch.** Under EIP-7702 the account key never loses control. With the key V1 stores, Settle can send a plain transaction (it needs a little ETH for gas) or re-delegate the account to a contract of our choosing. The exit path is real.
- **Nobody else.** There is no admin key, no upgrade path and no module injection. The contract adds no third party beyond those two key holders.

**Coverage:**
- **Base, Ethereum and BNB Chain:** the same address is delegated to the same contract on all three.
- **Polygon, Arbitrum and Optimism:** no delegation yet. It is presumably set on first use.
- **Not covered:** Solana wallets, which use a separate key and contract model.

**What this means:**
- **Custody.** Both companies independently hold a full hot copy of every user's key, so both are custodians in practice. That is the honest answer for the lawyer.
- **V2 requirement.** Keys move out of the app database into a KMS/HSM, and a tested "sweep without the provider" runbook exists before launch.
- **Questions for OnSwitch:** how they store keys, who can access the co-signer, and whether they offer a mode where only the platform holds the user key.
- **Positive finding.** The on-chain design is clean: immutable, no backdoor, with a two-signature check. The risk is entirely in **key storage at both companies**, not in the contracts.

## 3. Can Settle build its own? Layer by layer

| Layer | Build it ourselves? | What it takes | Main risk |
|---|---|---|---|
| **A. Wallets and chain monitoring** | **Yes, feasible.** | Either a managed key provider (MPC/TEE wallet infrastructure), or our own key management (KMS/HSM) plus a 4337/7702 bundler-and-paymaster service plus chain-event webhooks from an indexer. Keep the surface small: USDC/USDT on Base, Solana, BNB Chain, Ethereum, **and Tron**, which OnSwitch can't do. Use Circle's CCTP for native cross-chain USDC. Roughly 6–10 engineering-weeks for a production-grade version, plus monthly infra and indexer costs. | Key management is now unambiguously ours, so security and audit bear on us. The custody and regulatory status is the same as today, just explicit. |
| **B. Stablecoin → naira conversion** | **Not now.** | Licensed liquidity: OTC desks or exchange accounts, a pre-funded naira float sized to the peak payout day, treasury and rebalancing, FX price risk, 24/7 operations. | Capital, licences (dealing in digital assets for naira is SEC-regulated in Nigeria; banks need CBN-compliant VASP relationships) and operational risk. This is OnSwitch's real value. |
| **C. Naira payouts and collections** | **Only through licensed partners.** | A bank/BaaS or payments company for NIP payouts, virtual accounts and name lookup. | Partners require a licence or compliance posture for crypto-linked flows. |
| **D. Compliance** | **Yes, and we must anyway.** | A KYC provider for BVN/NIN/ID (tiered limits), sanctions screening of wallets and people, transaction monitoring, NFIU reporting. | Cost per check; policy design needs a compliance lead or advisor. |

## 4. Recommendation

1. **V2 launches on OnSwitch, behind a provider interface,** split into three: `WalletProvider`, `OfframpProvider` and `CollectionProvider`. Nothing outside those adapters knows the name OnSwitch.
2. **Build D (compliance) ourselves from day one.** It's required anyway, because OnSwitch does no KYC.
3. **Build A (our own wallet layer) as the next phase after launch.**
   - It removes OnSwitch's biggest weaknesses: custody ambiguity, no Tron, plan gating, unreliable webhooks and wrong fee estimates.
   - It cuts send fees to cost.
   - Existing users can keep their addresses, because we hold the keys and the accounts are plain key-pair accounts. Re-keying to fresh addresses comes later, for clean custody.
   - Cash-outs keep using OnSwitch the way V1 did 61 times: our wallet sends to their single-use deposit address. That works from any wallet.
4. **Add a second conversion and payout partner** for redundancy and price competition before relying on scale.
5. **Own B and C only if volume and a licence justify it.** Production has done $6,464.56 in 7 months; that is far below the scale where running our own naira float pays for itself.

**Decisions for the founder:**
- whether to pursue (3)
- getting the lawyer's view on custody now, rather than at launch
