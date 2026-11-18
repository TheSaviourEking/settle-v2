# ADR 0006: Key custody: escrow under an offline key at launch; own wallet layer next

Status: accepted. Phase 1 builds the port and a fake only. Phase 2 implements escrow under an offline
RSA key instead of a cloud KMS (see Decision §Implementation); the file name keeps its original slug.

## Context
Launch wallets are created and held by the provider. Users' money depends on us being able to leave: if the provider fails or we move to our own wallet layer, we must still be able to sweep funds. V1 stored encrypted keys in application tables.

## Decision
- A `KeyVault` port (`packages/ports/src/providers.ts`): `escrow(ref, key, expect)` returns an `Outcome<void>`. The key arrives as a `SecretHandoff` that the caller cannot log or persist elsewhere.
- At launch, the real adapter seals keys for an offline escrow key (§Implementation); keys never sit in application tables in a form the app can read. The original plan was a cloud KMS; KMS is now the upgrade path. At V1-to-V2 import, existing encrypted keys move into escrow and are dropped from the old tables.
- Phase 1 ships `packages/fakes/src/fakeVault.ts` only. No real keys exist in Phase 1.
- The exit runbook (sweep a test wallet using only the escrowed key) is rehearsed before launch.
- The next step is our own wallet layer behind the same `WalletProvider` port, with the vault as its key store.

### Implementation (Phase 2)
`@settle/adapter-escrow` (`createEscrowVault`), migration `0010_escrow.sql`.

**Envelope format.** The app encrypts locally and holds no decrypt capability:
1. A fresh 32-byte data key and 12-byte IV per seal. AES-256-GCM encrypts the 32 key bytes (the hex is decoded; the byte buffer is zeroed after sealing). The additional data is `settle-escrow:v1:{keyId}`, so a changed version or key id fails authentication.
2. RSA-OAEP with SHA-256 (MGF1-SHA-256) wraps the data key under the escrow public key: RSA, at least 4096 bits, PEM from `ESCROW_PUBLIC_KEY_PEM`.
3. The stored value is versioned JSON, binary fields base64url:
   `{ "v": 1, "keyId": "sha256:…", "wrappedDek": "…", "iv": "…", "ciphertext": "…", "tag": "…" }`.
   `keyId` (`ESCROW_KEY_ID`) is `sha256:` + hex of the public key's SPKI DER. Config and the vault both refuse a key id that is not the PEM's fingerprint. A future format bumps `v`; `open` refuses versions it does not know.

`open(envelope, unwrap)` is exported only from `@settle/adapter-escrow/breakglass`, never from the main entry. The dependency-cruiser rule `breakglass-stays-offline` allows only the break-glass tool (`tools/escrow`) and adapter-escrow's own tests to import it; no app or package source may. `unwrap` is an injected `(wrappedDek) => Promise<Uint8Array>`: today `fileKeyUnwrap(pemPath, passphrase)`, the RSA-OAEP-SHA256 decryption that `pnpm escrow:verify` runs on the offline machine. A KMS unwrap can be added later without touching the envelope format.

**Why an offline key, not KMS.** Cost and dependencies now. At our volume a KMS buys an HSM boundary and audited `Decrypt`, but adds a cloud account, IAM design and per-request cost to a stack that otherwise runs on one self-managed server. An offline private key gives the property that matters most, that no server can decrypt escrow, at zero running cost. The upgrade path is KMS: re-wrap each envelope's data key under a KMS key, with no change to the port and without decrypting any wallet key. Because the GCM additional data binds the `keyId` an envelope was sealed under, a re-wrapped envelope cannot simply carry a new `keyId`: it becomes envelope `v: 2`, which keeps the original `keyId` for the additional data and names the KMS key in a separate `wrapKeyId` (`docs/runbooks/escrow-exit.md`, "Upgrade to KMS later"). Recovery is slower (someone fetches the offline machine), which is acceptable for a break-glass path.

**Where the private key lives.** It is generated on an offline machine that never touches a network and is never copied to any server, CI system or developer laptop. `pnpm escrow:keygen` writes it passphrase-encrypted: PKCS#8 under PBES2, PBKDF2-HMAC-SHA256 with 1,000,000 iterations, AES-256-CBC (Node's own encrypted export uses OpenSSL's default of 2048 iterations, so the tool builds the structure itself). It is kept in three copies: two USB drives in separate physical locations and a printed copy of the PEM. The ceremony machine's copy is wiped. The public half and its fingerprint go into config. See `docs/runbooks/escrow-exit.md`.

**Who may hold the passphrase.** The founder, and one named second person, recorded by name in the exit runbook. No one else. A change of holder means rotating the passphrase on all three copies.

**Insert-only grants.** Schema `escrow` is separate from `public`. `settle_app` has `USAGE` on it and `INSERT` on `escrow.keys`, with no `SELECT`, `UPDATE` or `DELETE`: a compromised app can add envelopes but cannot list, read, overwrite or remove them. Idempotency uses `INSERT … ON CONFLICT DO NOTHING` with no conflict target, because naming one (`ON CONFLICT (ref)`) needs `SELECT` on `ref`. `ref` is the only unique constraint, so the two are equivalent, and a test pins that. Refs are `wallet:{providerAccountId}:{evmAddress}` (the base address, lowercased), for example `wallet:0f3c9a7e-acct:0x8ba1f109551bd432803012645ac136ddd64dba72`. Escrowing a ref twice keeps the first envelope; because the ref names the address and the vault checks the key derives it, the first envelope can only ever be that address's key. Reading is a break-glass act through role `settle_escrow_reader` (NOLOGIN; `SELECT` on `escrow.keys` and on the address columns of `wallet_addresses`, migration `0013`, so `escrow:verify` can compare the recovered address with the wallet's). It is granted to nobody by default. During a recovery an operator grants it to a named login, exports the rows to the offline machine, and revokes it.

**Address check (D2).** Before sealing, the vault derives the key's EVM address (`deriveEvmAddress` in `@settle/adapter-evm`) and compares it with the wallet's base address, which `provisionWallet` passes lowercased. If they differ, the key is not escrowed: the vault returns `rejected("ESCROW_KEY_MISMATCH")` and writes nothing, and the user goes to `needs_review` with no wallet rows. The same check runs in the fake vault, so a provider that hands back a key for a different address can never yield a "ready" wallet we cannot sweep. The derived address is stored beside the envelope (`evm_address`), so the break-glass operator can verify each recovered key.

The vault never logs or returns key material. Logs carry the ref, the expected address and a SQLSTATE or error class only. A DB failure is `unknown` (the insert may have committed), and retrying is safe.

## Consequences
- Provider lock-in is bounded by a rehearsed exit, not by trust.
- Application code and logs never see key material.
- No KMS dependency or running cost. The cost moves to operational discipline: the offline machine, three passphrase-encrypted copies and two passphrase holders. Recovery needs physical access.
- The app cannot decrypt or even read escrow. A leak of the database or the app server exposes envelopes that only the offline key opens.
