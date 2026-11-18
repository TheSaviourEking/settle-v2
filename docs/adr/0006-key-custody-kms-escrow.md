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

`open(envelope, unwrap)` is exported only from `@settle/adapter-escrow/breakglass`, never from the main entry. The dependency-cruiser rule `breakglass-stays-offline` forbids any app or package source from importing it. `unwrap` is the RSA decryption, done by the break-glass CLI (Phase 2 Task 12) on the offline machine.

**Why an offline key, not KMS.** Cost and dependencies now. At our volume a KMS buys an HSM boundary and audited `Decrypt`, but adds a cloud account, IAM design and per-request cost to a stack that otherwise runs on one self-managed server. An offline private key gives the property that matters most, that no server can decrypt escrow, at zero running cost. The upgrade path is KMS: re-wrap each envelope's data key under a KMS key (a new `keyId`, or `v: 2` if the shape changes), with no change to the port. Recovery is slower (someone fetches the offline machine), which is acceptable for a break-glass path.

**Where the private key lives.** It is generated on an offline machine that never touches a network and is never copied to any server, CI system or developer laptop. It is stored passphrase-encrypted (PKCS#8, AES-256, scrypt), in three copies: the offline machine and two encrypted removable media in separate physical locations. The public half and its fingerprint go into config.

**Who may hold the passphrase.** The founder, and one named second person, recorded by name in the exit runbook. No one else. A change of holder means rotating the passphrase on all three copies.

**Insert-only grants.** Schema `escrow` is separate from `public`. `settle_app` has `USAGE` on it and `INSERT` on `escrow.keys`, with no `SELECT`, `UPDATE` or `DELETE`: a compromised app can add envelopes but cannot list, read, overwrite or remove them. Idempotency uses `INSERT … ON CONFLICT DO NOTHING` with no conflict target, because naming one (`ON CONFLICT (ref)`) needs `SELECT` on `ref`. `ref` is the only unique constraint, so the two are equivalent, and a test pins that. Escrowing a ref twice keeps the first envelope. Reading is a break-glass act through role `settle_escrow_reader` (NOLOGIN, `SELECT` only). It is granted to nobody by default. During a recovery an operator grants it to a named login, exports the rows to the offline machine, and revokes it.

**Address check (D2).** Before sealing, the vault derives the key's EVM address (`deriveEvmAddress` in `@settle/adapter-evm`) and compares it with the wallet's base address, which `provisionWallet` passes lowercased. If they differ, the key is not escrowed: the vault returns `rejected("ESCROW_KEY_MISMATCH")` and writes nothing, and the user goes to `needs_review` with no wallet rows. The same check runs in the fake vault, so a provider that hands back a key for a different address can never yield a "ready" wallet we cannot sweep. The derived address is stored beside the envelope (`evm_address`), so the break-glass operator can verify each recovered key.

The vault never logs or returns key material. Logs carry the ref, the expected address and a SQLSTATE or error class only. A DB failure is `unknown` (the insert may have committed), and retrying is safe.

## Consequences
- Provider lock-in is bounded by a rehearsed exit, not by trust.
- Application code and logs never see key material.
- No KMS dependency or running cost. The cost moves to operational discipline: the offline machine, three passphrase-encrypted copies and two passphrase holders. Recovery needs physical access.
- The app cannot decrypt or even read escrow. A leak of the database or the app server exposes envelopes that only the offline key opens.
