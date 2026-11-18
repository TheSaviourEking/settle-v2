-- Key escrow (ADR 0006). The application seals each wallet key under an offline RSA-4096 escrow
-- public key and inserts the envelope here. Insert-only for the app: it can never read escrow
-- back, so a compromised app server yields ciphertext it cannot decrypt and cannot even list.
-- Runs as the owner.

CREATE SCHEMA escrow;
REVOKE ALL ON SCHEMA escrow FROM PUBLIC;

CREATE TABLE escrow.keys (
  -- wallet:{providerAccountId}:{evmAddress}. Escrowing a ref twice keeps the first envelope
  -- (INSERT ... ON CONFLICT DO NOTHING). The primary key must stay the only unique constraint:
  -- the app's ON CONFLICT has no target, because naming one needs SELECT on its columns.
  ref         text PRIMARY KEY CHECK (ref <> ''),
  -- sha256:{hex of the escrow public key's SPKI DER} (ESCROW_KEY_ID).
  key_id      text NOT NULL CHECK (key_id ~ '^sha256:[0-9a-f]{64}$'),
  -- {"v":1,"keyId","wrappedDek","iv","ciphertext","tag"}, binary fields base64url.
  envelope    jsonb NOT NULL CHECK (
    envelope ->> 'v' = '1'
    AND envelope ->> 'keyId' = key_id
    AND envelope ->> 'wrappedDek' ~ '^[A-Za-z0-9_-]+$'
    AND envelope ->> 'iv' ~ '^[A-Za-z0-9_-]+$'
    AND envelope ->> 'ciphertext' ~ '^[A-Za-z0-9_-]+$'
    AND envelope ->> 'tag' ~ '^[A-Za-z0-9_-]+$'
  ),
  -- The address the key was checked to derive before sealing, lowercased.
  evm_address text NOT NULL CHECK (evm_address ~ '^0x[0-9a-f]{40}$'),
  created_at  timestamptz NOT NULL
);

REVOKE ALL ON escrow.keys FROM PUBLIC;
GRANT USAGE ON SCHEMA escrow TO settle_app;
-- No SELECT, UPDATE or DELETE. A targetless ON CONFLICT DO NOTHING needs only INSERT.
GRANT INSERT ON escrow.keys TO settle_app;

-- Reading escrow is a break-glass act: this role is granted to nobody by default. An operator
-- grants it to a named login for the duration of a recovery (ADR 0006), then revokes it.
-- Roles are cluster-wide, so tolerate a concurrent creator.
DO $$
BEGIN
  CREATE ROLE settle_escrow_reader NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
-- A pre-existing role of this name may have been created with LOGIN: it must never sign in itself.
ALTER ROLE settle_escrow_reader NOLOGIN;
GRANT USAGE ON SCHEMA escrow TO settle_escrow_reader;
GRANT SELECT ON escrow.keys TO settle_escrow_reader;
