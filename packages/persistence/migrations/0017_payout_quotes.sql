-- Cash-out: locked quotes, payouts and their event history. Runs as the owner.
-- Quotes are written by Task 8 (the quote), payouts by Task 9 (confirming a quote); one migration
-- creates both so the second needs none. Amounts are micro-USD or kobo, numeric(38,0); rates are
-- decimal text, never floats. Times come from the application clock.

CREATE TABLE payout_quotes (
  id                  uuid PRIMARY KEY,
  user_id             uuid NOT NULL REFERENCES users (id),
  bank_account_id     uuid NOT NULL REFERENCES bank_accounts (id),
  -- Cashed out in full: the balance goes down by this much. The fee is part of it.
  amount_usd          numeric(38, 0) NOT NULL CHECK (amount_usd > 0),
  fee_bps             integer NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000),
  fee_usd             numeric(38, 0) NOT NULL CHECK (fee_usd >= 0 AND fee_usd < amount_usd),
  provider_rate       text NOT NULL CHECK (provider_rate ~ '^[0-9]+(\.[0-9]+)?$'),
  effective_rate      text NOT NULL CHECK (effective_rate ~ '^[0-9]+\.[0-9]{2}$'),
  ngn_gross_kobo      numeric(38, 0) NOT NULL CHECK (ngn_gross_kobo > 0),
  fee_ngn_kobo        numeric(38, 0) NOT NULL CHECK (fee_ngn_kobo >= 0),
  ngn_net_kobo        numeric(38, 0) NOT NULL CHECK (ngn_net_kobo > 0),
  expires_at          timestamptz NOT NULL,
  provider_expires_at timestamptz NOT NULL,
  -- The config versions the quote was decided under.
  fee_version         integer NOT NULL CHECK (fee_version >= 1),
  risk_version        integer NOT NULL CHECK (risk_version >= 1),
  limits_version      integer NOT NULL CHECK (limits_version >= 1),
  created_at          timestamptz NOT NULL DEFAULT now(),
  -- Set when a payout is created from it: a quote is used at most once.
  used_at             timestamptz,
  CHECK (expires_at <= provider_expires_at)
);
CREATE INDEX payout_quotes_user_idx ON payout_quotes (user_id, created_at DESC);

REVOKE ALL ON payout_quotes FROM PUBLIC;
GRANT SELECT, INSERT ON payout_quotes TO settle_app;
GRANT UPDATE (used_at) ON payout_quotes TO settle_app;

CREATE TABLE payouts (
  id                  uuid PRIMARY KEY,
  user_id             uuid NOT NULL REFERENCES users (id),
  serial              text NOT NULL UNIQUE,
  -- One payout per quote.
  quote_id            uuid NOT NULL UNIQUE REFERENCES payout_quotes (id),
  bank_account_id     uuid NOT NULL REFERENCES bank_accounts (id),
  -- What the person sees of the account ("GTBank ••6789"): no account number.
  bank_label          text NOT NULL,
  amount_usd          numeric(38, 0) NOT NULL CHECK (amount_usd > 0),
  fee_usd             numeric(38, 0) NOT NULL CHECK (fee_usd >= 0),
  fee_bps             integer NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000),
  ngn_net_kobo        numeric(38, 0) NOT NULL CHECK (ngn_net_kobo > 0),
  -- What the provider reports it paid out; null until it reports.
  ngn_out_kobo        numeric(38, 0) CHECK (ngn_out_kobo >= 0),
  effective_rate      text NOT NULL,
  funding_mode        text NOT NULL CHECK (funding_mode IN ('deposit_address', 'from_account')),
  state               text NOT NULL CHECK (state IN (
    'reserved', 'initiated', 'funding', 'funding_unknown', 'funded', 'processing',
    'completed', 'failed', 'returning', 'returned', 'needs_review')),
  state_version       integer NOT NULL DEFAULT 0 CHECK (state_version >= 0),
  provider_status     text CHECK (provider_status IN (
    'awaiting_deposit', 'processing', 'scheduled', 'completed', 'failed', 'reversed', 'blocked')),
  deposit_address     text,
  deposit_amount_usd  numeric(38, 0) CHECK (deposit_amount_usd > 0),
  deposit_expires_at  timestamptz,
  funding_from_block  numeric(38, 0) CHECK (funding_from_block >= 0),
  transfer_ref        text,
  transfer_tx_hash    text,
  failure_reason      text,
  fee_version         integer NOT NULL CHECK (fee_version >= 1),
  risk_version        integer NOT NULL CHECK (risk_version >= 1),
  limits_version      integer NOT NULL CHECK (limits_version >= 1),
  created_at          timestamptz NOT NULL DEFAULT now(),
  initiated_at        timestamptz,
  funded_at           timestamptz,
  completed_at        timestamptz,
  slow_notified_at    timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payouts_user_idx ON payouts (user_id, created_at DESC);
-- The daily-limit sum: a user's payouts since a time, by state.
CREATE INDEX payouts_user_day_idx ON payouts (user_id, created_at) WHERE state NOT IN ('failed', 'returned');
-- The worker's sweep for payouts still moving.
CREATE INDEX payouts_open_idx ON payouts (state, updated_at)
  WHERE state NOT IN ('completed', 'failed', 'returned', 'needs_review');

REVOKE ALL ON payouts FROM PUBLIC;
GRANT SELECT, INSERT ON payouts TO settle_app;
-- Column-level UPDATE: only what moves as a payout progresses. Who, how much and which quote never change.
GRANT UPDATE (
  state, state_version, provider_status, ngn_out_kobo, deposit_address, deposit_amount_usd, deposit_expires_at,
  funding_from_block, transfer_ref, transfer_tx_hash, failure_reason,
  initiated_at, funded_at, completed_at, slow_notified_at, updated_at
) ON payouts TO settle_app;

CREATE TABLE payout_events (
  id         uuid PRIMARY KEY,
  payout_id  uuid NOT NULL REFERENCES payouts (id),
  at         timestamptz NOT NULL,
  from_state text CHECK (from_state IN (
    'reserved', 'initiated', 'funding', 'funding_unknown', 'funded', 'processing',
    'completed', 'failed', 'returning', 'returned', 'needs_review')),
  to_state   text NOT NULL CHECK (to_state IN (
    'reserved', 'initiated', 'funding', 'funding_unknown', 'funded', 'processing',
    'completed', 'failed', 'returning', 'returned', 'needs_review')),
  event      jsonb NOT NULL
);
CREATE INDEX payout_events_payout_idx ON payout_events (payout_id, at, id);

-- Append-only, even for the owner (privileges alone do not bind table owners). Same shape as 0014.
CREATE FUNCTION payout_events_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER payout_events_append_only
  BEFORE UPDATE OR DELETE ON payout_events
  FOR EACH ROW EXECUTE FUNCTION payout_events_append_only();

REVOKE ALL ON payout_events FROM PUBLIC;
GRANT SELECT, INSERT ON payout_events TO settle_app;

-- A deposit that funds (or refunds) a payout points at it. Set once, by the payout flow.
ALTER TABLE deposits ADD COLUMN payout_id uuid REFERENCES payouts (id);
CREATE INDEX deposits_payout_idx ON deposits (payout_id) WHERE payout_id IS NOT NULL;
GRANT UPDATE (payout_id) ON deposits TO settle_app;
