# Runbook: escrow key ceremony, drills and provider exit

Why this exists: every wallet key is sealed under an offline RSA-4096 escrow key (ADR 0006). If the
wallet provider fails, or we move to our own wallet layer, this key is how we sweep users' money out.
The private half never touches a networked machine, a server, CI or a developer laptop.

Tools: `tools/escrow/dist/keygen-cli.js` and `tools/escrow/dist/verify-cli.js`, run with plain `node`. Both
refuse to run while a non-loopback network interface is up, unless given `--i-am-offline`.

**Build them online, run them offline.** `pnpm escrow:keygen` and `pnpm escrow:verify` rebuild first, and pnpm
(through corepack) may try to download itself: that fails, or worse, needs a network, on the offline machine. So
on an online machine prepare the folder once:

```sh
pnpm install
pnpm turbo build --filter=@settle/tool-escrow...    # the tool and the packages it imports
```

Copy the whole repository folder (with `node_modules` and every `dist/`) to a USB drive as one archive
(`tar czf settle-escrow.tgz <repo folder>`): pnpm's `node_modules` is made of symlinks, which a FAT32 or exFAT stick
cannot hold, so extract it on the offline machine's own disk (`tar xzf`). The offline machine needs
Node 22 or later, and never runs `pnpm` or `corepack`: only `node tools/escrow/dist/keygen-cli.js` and
`node tools/escrow/dist/verify-cli.js`.

## Passphrase holders

Exactly two people hold the passphrase. A change of holder means a new passphrase on every copy of the key
(see "Rotating the passphrase").

| Holder | Name | Since |
|---|---|---|
| Founder | _(name)_ | _(date of ceremony)_ |
| Second holder | _(name)_ | _(date of ceremony)_ |

Fill this table in at the ceremony and commit it. No one else is told the passphrase.

## 1. Key ceremony (once)

You need: the offline machine (a laptop with its wireless hardware disabled, or a live USB booted with
networking off), two new USB drives, a printer that is not on a network (or one connected by cable to the
offline machine only), both passphrase holders, and a copy of this repository on a USB drive with
dependencies installed and the tools built (see "Build them online, run them offline" above).

1. Boot the offline machine with networking off. Unplug any network cable.
2. Copy the repository onto the offline machine's local disk.
3. Run keygen, writing **outside** the repository (keygen refuses a git working tree):

   ```sh
   node tools/escrow/dist/keygen-cli.js --out ~/escrow-ceremony
   ```

   `--out` must be on a filesystem that supports hard links (ext4, APFS, NTFS), not FAT32 or exFAT:
   keygen writes temp files and hard-links them into place so a failed run leaves nothing half-written.
   Write to the offline machine's own disk, then copy the files to the USB drives in step 6. Most
   USB sticks come formatted FAT32 or exFAT, so do not point `--out` at one.

   If a link-local-only interface (for example a virtual interface the OS always creates) makes keygen
   refuse, confirm the machine really has no network, then add `--i-am-offline`.
4. Enter the passphrase twice (at least 16 characters; it is not echoed). The holders agree it on the
   spot and each writes it down on paper kept apart from every copy of the key. It is never typed into
   a networked device, a password manager that syncs, or a chat.
5. keygen writes, owner-readable only:
   - `escrow-private.pem`: the private key, PKCS#8 under PBES2 (PBKDF2-HMAC-SHA256, 1,000,000
     iterations, AES-256-CBC). Useless without the passphrase.
   - `escrow-public.pem.b64`: the public key, base64, for `ESCROW_PUBLIC_KEY_PEM`.
   - `escrow-key-id.txt`: the fingerprint, `sha256:…`, for `ESCROW_KEY_ID`. It is also printed.
6. Make three copies of `escrow-private.pem`:
   - USB drive A, kept by the founder.
   - USB drive B, kept by the second holder, in a different building.
   - A printed copy of the PEM (it is text), sealed in an envelope and kept with drive A or B's
     holder in a safe. It survives a dead USB drive. To restore it, retype or OCR it on the offline
     machine and check it with a drill (step 3).
7. Copy `escrow-public.pem.b64` and `escrow-key-id.txt` to a third USB drive for step 2. These are public.
8. Wipe the offline machine's copy: delete `~/escrow-ceremony`, and if it was a live USB, power off (its
   RAM disk goes with it). If it was a laptop, securely erase the folder.
9. Record the ceremony date, the fingerprint and the holders in the table above.

## 2. Configure each environment

The public key and fingerprint go into each environment's env file (staging and production; local and CI use
generated test keys):

```sh
ESCROW_PUBLIC_KEY_PEM=<contents of escrow-public.pem.b64>
ESCROW_KEY_ID=<contents of escrow-key-id.txt>
```

The app refuses to start if the fingerprint is not the key's (`packages/config`). The app can only insert into
`escrow.keys`; it cannot read it back.

## 3. Quarterly drill: verify 3 random wallets

Proves the key, the passphrase and the envelopes still work together. Takes about 30 minutes. Do it every
quarter and after any change to the escrow code.

**On the box, as `deploy`** (never the offline machine). Postgres publishes no port, so the export runs inside the
environment's postgres container with `docker compose exec -T`, and `\copy ... to stdout` writes to files on the
box. Inside the container the local socket needs no password, so the drill login gets none: it cannot log in over
the network at all. `VALID UNTIL` does not apply under the container's trust authentication. The `DROP ROLE` below is mandatory; check `\du` afterwards.

1. Set up a scratch folder outside the checkout and two helpers (production shown; use `staging` the same way):

   ```sh
   E=production
   D=/srv/settle/$E/repo/deploy
   mkdir -m 700 ~/escrow-drill-$(date +%F) && cd ~/escrow-drill-$(date +%F)
   dc() { docker compose --project-directory "$D" -f "$D/compose.yml" -f "$D/compose.$E.yml" "$@"; }
   OWNER="$(sed -n 's/^POSTGRES_USER=//p' "$D/env/$E.owner.env")"; DB="$(sed -n 's/^POSTGRES_DB=//p' "$D/env/$E.owner.env")"
   ```

   As the owner, create a drill login for today only:

   ```sh
   dc exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "$OWNER" -d "$DB" \
     -c "CREATE ROLE escrow_drill_20270215 LOGIN VALID UNTIL '2027-02-16' IN ROLE settle_escrow_reader"
   ```

   `settle_escrow_reader` can read `escrow.keys` and the address columns of `wallet_addresses`, nothing else.
2. As the drill login, pick 3 random accounts and export their rows to files here:

   ```sh
   q() { dc exec -T postgres psql -X -v ON_ERROR_STOP=1 -U escrow_drill_20270215 -d "$DB" -At "$@"; }
   q -c "select provider_account_id from wallet_addresses where chain = 'base' order by random() limit 3" > accounts.txt
   IN="$(sed "s/.*/'&'/" accounts.txt | paste -sd, -)"
   q -c "\copy (select chain, address, provider_account_id from wallet_addresses where chain = 'base' and provider_account_id in ($IN)) to stdout csv" > wallet_addresses.csv
   q -c "\copy (select k.ref, k.key_id, k.envelope, k.evm_address, k.created_at from escrow.keys k join wallet_addresses w on k.ref = 'wallet:' || w.provider_account_id || ':' || w.address where w.chain = 'base' and w.provider_account_id in ($IN)) to stdout csv" > escrow_keys.csv
   wc -l accounts.txt wallet_addresses.csv escrow_keys.csv    # 3 lines each
   ```

3. Drop the drill login straight away:
   `dc exec -T postgres psql -X -U "$OWNER" -d "$DB" -c "DROP ROLE escrow_drill_20270215"`.
4. From your operations machine, copy the three files off the box (`scp 'deploy@<box>:escrow-drill-*/*' .`), then
   delete the folder on the box (`rm -r ~/escrow-drill-*`), and copy the files to a USB drive. They hold ciphertext
   and addresses only.

**On the offline machine** (networking off), with Postgres 16 installed on its image:

5. Load the export into an empty local database. Refs are `wallet:{providerAccountId}:{evmAddress}`
   (base address, lowercased), for example `wallet:0f3c9a7e-acct:0x8ba1f109551bd432803012645ac136ddd64dba72`.

   ```sh
   createdb escrow_drill
   psql escrow_drill -f tools/escrow/drill-schema.sql
   psql escrow_drill -c "\copy wallet_addresses from 'wallet_addresses.csv' csv"
   psql escrow_drill -c "\copy escrow.keys from 'escrow_keys.csv' csv"
   ```

6. Plug in USB drive A or B. For each account, run verify against the local copy and enter the passphrase
   when asked:

   ```sh
   export DATABASE_ESCROW_URL=postgres://localhost/escrow_drill
   for a in $(cat accounts.txt); do node tools/escrow/dist/verify-cli.js --account "$a" --key /media/escrow-a/escrow-private.pem; done
   ```

   verify finds the account's single base address, builds the exact ref, opens the envelope with the
   private key, derives the EVM address and compares it with `escrow.keys.evm_address` and
   `wallet_addresses`. It prints exactly `match` or `MISMATCH`, never key material.

   | Exit | Output | Meaning |
   |---|---|---|
   | 0 | `match` | The escrowed key controls the wallet. |
   | 1 | `MISMATCH` | The envelope does not open, or opens to a key for another address. Incident: stop and escalate. |
   | 2 | `not found` | The account has no base address, or no envelope. Check the account id; a ready wallet with no envelope is an incident. |
   | 3 | `could not open the escrow key` | Wrong passphrase, unreadable PEM, or an envelope sealed for a different escrow key. |
   | 4 | other | Usage, database or environment error. |

7. Drop the local database (`dropdb escrow_drill`), delete the CSVs, unmount the key drive and return it.
8. Record the date, the three account ids and the results in the drill log at the end of this runbook.

## 4. Full exit: sweep with only the escrowed key

**Phase 10 rehearsal.** Spec §9 requires this to be rehearsed before launch: sweep a test wallet with only the
escrowed key, without the provider. The signing tool for step 4 is built for that rehearsal; until then this
section is the procedure it must implement.

Why it works: each provider wallet is an EIP-7702-delegated EOA (`docs/v2/onswitch-audit.md`). The account key
never loses control, so a plain transaction signed with it moves funds without the provider's co-signer.
Solana keys are not escrowed and are not covered.

Rehearsal setup: in staging, provision a test wallet through the real provider and send it 1 USDC on Base.

1. Export as in the drill (steps 1 to 4), for the test account only, or for every account in a real exit
   (drop the `limit` and the account filter).
2. On the offline machine, run verify for each account. Only `match` accounts are swept; anything else is
   handled by hand.
3. From an online gas wallet, send each wallet to be swept just enough ETH on Base for one ERC-20 transfer.
4. On the offline machine, for each wallet: open the envelope (the same steps as verify), sign an EIP-1559
   USDC (and USDT) `transfer` of the whole balance to the exit treasury address, and write only the signed raw
   transaction to the USB drive. Nonces and balances are read on the online machine beforehand and carried
   over. The private keys stay on the offline machine and are discarded with its RAM.
5. On the online machine, broadcast the signed transactions and confirm them on a block explorer.
6. Record the date, the test wallet, the transaction hashes and anything that did not go to plan. The
   rehearsal passes when the test wallet's USDC reaches the treasury and the provider was never called.

## 5. Upgrade to KMS later

When the volume justifies a cloud KMS (ADR 0006):

1. Create an asymmetric RSA-4096 KMS key (`RSA_DECRYPT`, OAEP SHA-256) and note its public key's fingerprint
   as the new key id.
2. Export all of `escrow.keys` as in the drill.
3. On the offline machine, run a batch re-wrap script (added at that time): for each envelope, unwrap the
   32-byte data key with the offline key, wrap the same data key under the KMS public key, and discard the
   plaintext data key. The ciphertext, IV and tag are copied unchanged, so the wallet keys inside are never
   decrypted. The GCM additional data binds the key id the envelope was sealed under, so a re-wrapped
   envelope keeps that id for the additional data and records the KMS key separately: this is envelope
   `v: 2` (`{ v: 2, keyId, wrapKeyId, … }`), and `open` learns it in the same change.
4. Load the re-wrapped envelopes as the owner, switch `ESCROW_PUBLIC_KEY_PEM` and `ESCROW_KEY_ID` to the KMS
   key, and add a KMS `Unwrap` beside `fileKeyUnwrap` in `tools/escrow`. Keep the offline key until a drill
   passes with KMS.

## Rotating the passphrase

On the offline machine, with both holders present, re-encrypt the key with the same parameters keygen uses.
OpenSSL prompts for the old passphrase, then twice for the new one; the key is never written in clear:

```sh
openssl pkcs8 -topk8 -in escrow-private.pem -v2 aes-256-cbc -v2prf hmacWithSHA256 -iter 1000000 -out escrow-private.new.pem
```

Replace all three copies (reprint the paper copy and destroy the old one), update the holders table, and run a
drill with the new passphrase. The public key and key id do not change.

## Drill log

| Date | Accounts | Result | By |
|---|---|---|---|
