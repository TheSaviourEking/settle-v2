# ADR 0009: field encryption for PII columns

Status: accepted for Phase 2.

## What is encrypted

Bank account numbers (`bank_accounts`). The table no longer has an `account_number` column. It has three:

- `account_number_sealed`: AES-256-GCM with a random 12-byte IV, in the format `v1.{keyId}.{base64url(iv)}.{base64url(ciphertext)}.{base64url(tag)}`.
- `account_number_bidx`: a blind index, HMAC-SHA256 of the number, hex. Equality lookups and the `UNIQUE (user_id, bank_code, account_number_bidx)` constraint use it. `(bank_code, account_number_bidx)` is indexed so we can find every user holding an account without decrypting.
- `account_number_last4`: shown to the user, and kept out of the ciphertext so display needs no key.

Account names, bank codes and the verified flag stay in plaintext. `public_profiles` reads only `verified`.

Persistence does the work (`createFieldCipher` in `packages/persistence/src/crypto/fieldCipher.ts`, passed to `createUnitOfWork(db, { cipher })`). The repo seals on write and opens on read, so the application and the apps only ever see plaintext numbers, and sealed values never leave persistence. Database dumps, WAL archives and read replicas hold no account numbers. A driver or ORM error that echoes query parameters carries the sealed value, not the number.

Each sealed value is bound to its key id and its column. The GCM additional authenticated data is `v1.{keyId}.{field}`, where `field` is the label the repo passes to `seal` and `open` (`bank_accounts.account_number`). A sealed value copied into another column, or relabelled under another key id, fails authentication instead of opening.

Only `node:crypto` is used. Each 32-byte key in `PII_KEYS` is never used directly. HKDF-SHA256 derives a sealing subkey (`settle/seal/v1`) and an index subkey (`settle/bidx/v1`), so no key is used for two algorithms.

## Keys and rotation

`PII_KEYS` is `id:base64,id:base64,...`. `PII_KEY_CURRENT` names the key that new values are sealed under. Every listed key stays loaded for opening. To rotate:

1. Append a new key to `PII_KEYS` and set `PII_KEY_CURRENT` to its id. Deploy. New writes use the new key, and old rows still open because the key id is in each sealed value.
2. Optionally, re-seal old rows under the new key with a one-off job (this is not built yet).
3. Remove an old key only once no row references its id. Opening a value under a missing id throws `UnknownKeyId`, never a wrong plaintext.

Key ids must not contain `.`.

## Why the blind index uses the first key

The index has to be stable: the same number must give the same index for every row ever written, or the unique constraint and lookups silently stop matching after a rotation. So the index never follows `PII_KEY_CURRENT`. It always uses the **first** key in `PII_KEYS` order. `loadEnv` keeps that order in `piiKeys.order`, because a JS object does not keep insertion order for integer-like ids such as `1` and `2`. Rotation appends keys and never reorders them, so the first key stays put.

Rotating the index key itself means re-indexing every row (open, recompute and write in one migration job). We will do that only if the first key is compromised. The index alone reveals equality, not the number. Because a NUBAN is 10 digits, anyone holding the index key can brute-force it, so the index key is as sensitive as the sealing keys.

## Environments

`loadEnv` requires `PII_KEYS` and `PII_KEY_CURRENT` on staging and production. On `local` and `ci` they may be unset, and the composition roots then fall back to a dev cipher that is internal to `fieldCipherForEnv` and not exported. That cipher uses a fixed, publicly known key that protects nothing, so dev databases stay readable across restarts. `fieldCipherForEnv` refuses the fallback on any other `SETTLE_ENV`. Tests use `testCipher()` from `@settle/persistence/testing`, which uses a random key per process.

Migration `0009` has no backfill. It refuses to run if `bank_accounts` has rows, and dev databases are recreated with `pnpm db:up`.

## Phase 5: BVN and NIN

BVN and NIN will be stored the same way, with the same cipher, the same keys, their own AAD field labels (`users.bvn`, `users.nin`), and the `_sealed` / `_bidx` (and, where display needs it, `_last4`) columns. Each will have its own HKDF index subkey label (for example `settle/bidx/bvn/v1`). That way equal digit strings in different fields don't share an index value, and an index of one kind can't be used to probe another.
