# ADR 0006: Key custody: KMS escrow at launch; own wallet layer next

Status: accepted. Phase 1 builds the port and a fake only.

## Context
Launch wallets are created and held by the provider. Users' money depends on us being able to leave: if the provider fails or we move to our own wallet layer, we must still be able to sweep funds. V1 stored encrypted keys in application tables.

## Decision
- A `KeyVault` port (`packages/ports/src/providers.ts`): `escrow(ref, key)` returns an `Outcome<void>`. The key arrives as a `SecretHandoff` that the caller cannot log or persist elsewhere.
- At launch, the real adapter writes keys into a cloud KMS escrow; keys never sit in application tables. At V1-to-V2 import, existing encrypted keys move into escrow and are dropped from the old tables.
- Phase 1 ships `packages/fakes/src/fakeVault.ts` only. No real keys exist in Phase 1.
- The exit runbook (sweep a test wallet using only the escrowed key) is rehearsed before launch.
- The next step is our own wallet layer behind the same `WalletProvider` port, with the vault as its key store.

## Consequences
- Provider lock-in is bounded by a rehearsed exit, not by trust.
- Application code and logs never see key material.
- Cost: a KMS dependency and an access-control design for who may read escrow, to be written with the real adapter.
