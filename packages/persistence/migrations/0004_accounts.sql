-- Accounts: verified bank accounts, provisioned wallets, deposit addresses, public profile view.
-- Also tightens the identity grants to column-level UPDATE (the app may flip only what it must).
-- Runs as the owner.

CREATE TABLE bank_accounts (
  id             uuid PRIMARY KEY,
  user_id        uuid NOT NULL REFERENCES users (id),
  bank_code      text NOT NULL,
  account_number text NOT NULL,
  account_name   text NOT NULL,
  verified       boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, bank_code, account_number)
);

CREATE TABLE wallet_accounts (
  id                  uuid PRIMARY KEY,
  user_id             uuid NOT NULL UNIQUE REFERENCES users (id),
  provider            text NOT NULL,
  provider_account_id text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_account_id)
);

-- EVM addresses are stored lowercased by the application (normalizeAddress); (chain, address) is global.
CREATE TABLE wallet_addresses (
  chain               text NOT NULL,
  address             text NOT NULL,
  user_id             uuid NOT NULL REFERENCES users (id),
  provider_account_id text NOT NULL,
  PRIMARY KEY (chain, address)
);
CREATE INDEX wallet_addresses_user_id_idx ON wallet_addresses (user_id);

-- Public, non-sensitive projection. Runs with the owner's rights, so the app needs no access to
-- bank_accounts to read it.
CREATE VIEW public_profiles AS
  SELECT u.username,
         u.display_name,
         EXISTS (SELECT 1 FROM bank_accounts b WHERE b.user_id = u.id AND b.verified) AS verified_bank,
         (date_trunc('month', u.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS member_since
  FROM users u;

REVOKE ALL ON bank_accounts, wallet_accounts, wallet_addresses, public_profiles FROM PUBLIC;
GRANT SELECT, INSERT ON bank_accounts, wallet_accounts, wallet_addresses TO settle_app;
GRANT SELECT ON public_profiles TO settle_app;

-- Column-level UPDATE: only the columns the application legitimately changes.
REVOKE UPDATE ON users, sign_in_codes, sessions, signup_tickets FROM settle_app;
GRANT UPDATE (wallet_status, tier) ON users TO settle_app;
GRANT UPDATE (attempts, used_at) ON sign_in_codes TO settle_app;
GRANT UPDATE (revoked_at) ON sessions TO settle_app;
GRANT UPDATE (used_at) ON signup_tickets TO settle_app;
