-- The offline machine's local copy of an escrow export (docs/runbooks/escrow-exit.md). Only the
-- columns `pnpm escrow:verify` reads; no grants, no foreign keys. Load into an empty local database.

CREATE SCHEMA escrow;

CREATE TABLE escrow.keys (
  ref         text PRIMARY KEY,
  key_id      text NOT NULL,
  envelope    jsonb NOT NULL,
  evm_address text NOT NULL,
  created_at  timestamptz NOT NULL
);

CREATE TABLE wallet_addresses (
  chain               text NOT NULL,
  address             text NOT NULL,
  provider_account_id text NOT NULL,
  PRIMARY KEY (chain, address)
);
