-- Outgoing transfers (a send to a Settle user, or a withdrawal to a saved address): locked quotes, transfers
-- and their event history, plus the links from deposits and receipts back to a send. Runs as the owner.
-- Mirrors 0017 (payouts). Amounts are micro-USD, numeric(38,0). Times come from the application clock.
-- The state list must equal TRANSFER_STATES in @settle/contracts (a test compares them).

CREATE TABLE transfer_quotes (
  id                 uuid PRIMARY KEY,
  user_id            uuid NOT NULL REFERENCES users (id),
  kind               text NOT NULL CHECK (kind IN ('send', 'withdraw')),
  recipient_user_id  uuid REFERENCES users (id),
  -- The saved address table arrives with withdrawals; until then this is a plain id.
  withdraw_address_id uuid,
  to_address         text NOT NULL,
  -- The principal. The sender pays the network cost on top: amount + buffer is reserved.
  amount_usd         numeric(38, 0) NOT NULL CHECK (amount_usd >= 1000000),
  buffer_usd         numeric(38, 0) NOT NULL CHECK (buffer_usd >= 0),
  estimate_usd       numeric(38, 0) NOT NULL CHECK (estimate_usd >= 0),
  -- The payment request this pays, if any.
  link_id            uuid REFERENCES payment_links (id),
  note               text CHECK (note IS NULL OR char_length(note) <= 80),
  risk_version       integer NOT NULL CHECK (risk_version >= 1),
  limits_version     integer NOT NULL CHECK (limits_version >= 1),
  flags_version      integer NOT NULL CHECK (flags_version >= 1),
  expires_at         timestamptz NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  -- Set when a transfer is created from it: a quote is used at most once.
  used_at            timestamptz,
  CHECK ((kind = 'send' AND recipient_user_id IS NOT NULL AND withdraw_address_id IS NULL)
      OR (kind = 'withdraw' AND recipient_user_id IS NULL AND withdraw_address_id IS NOT NULL))
);
CREATE INDEX transfer_quotes_user_idx ON transfer_quotes (user_id, created_at DESC);

REVOKE ALL ON transfer_quotes FROM PUBLIC;
GRANT SELECT, INSERT ON transfer_quotes TO settle_app;
GRANT UPDATE (used_at) ON transfer_quotes TO settle_app;

CREATE TABLE transfers (
  id                 uuid PRIMARY KEY,
  user_id            uuid NOT NULL REFERENCES users (id),
  serial             text NOT NULL UNIQUE,
  -- One transfer per quote.
  quote_id           uuid NOT NULL UNIQUE REFERENCES transfer_quotes (id),
  kind               text NOT NULL CHECK (kind IN ('send', 'withdraw')),
  recipient_user_id  uuid REFERENCES users (id),
  withdraw_address_id uuid,
  to_address         text NOT NULL,
  amount_usd         numeric(38, 0) NOT NULL CHECK (amount_usd >= 1000000),
  buffer_usd         numeric(38, 0) NOT NULL CHECK (buffer_usd >= 0),
  link_id            uuid REFERENCES payment_links (id),
  note               text CHECK (note IS NULL OR char_length(note) <= 80),
  state              text NOT NULL CHECK (state IN (
    'reserved', 'sending', 'send_unknown', 'send_unseen', 'sent', 'completed', 'failed', 'needs_review')),
  state_version      integer NOT NULL DEFAULT 0 CHECK (state_version >= 0),
  -- The chain head when the send was committed: evidence is searched from here.
  from_block         numeric(38, 0) CHECK (from_block >= 0),
  tx_hash            text,
  provider_ref       text,
  reported_fee_usd   numeric(38, 0) CHECK (reported_fee_usd >= 0),
  actual_fee_usd     numeric(38, 0) CHECK (actual_fee_usd >= 0),
  failure_reason     text,
  review_flagged_at  timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  sending_at         timestamptz,
  sent_at            timestamptz,
  completed_at       timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'send' AND recipient_user_id IS NOT NULL AND withdraw_address_id IS NULL)
      OR (kind = 'withdraw' AND recipient_user_id IS NULL AND withdraw_address_id IS NOT NULL))
);
CREATE INDEX transfers_user_idx ON transfers (user_id, created_at DESC);
-- The daily-limit sum.
CREATE INDEX transfers_user_day_idx ON transfers (user_id, created_at) WHERE state <> 'failed';
-- A transaction hash belongs to at most one transfer.
CREATE UNIQUE INDEX transfers_tx_hash_idx ON transfers (tx_hash) WHERE tx_hash IS NOT NULL;
-- The worker's sweep for transfers still being resolved.
CREATE INDEX transfers_open_idx ON transfers (state, updated_at)
  WHERE state IN ('sending', 'send_unknown', 'send_unseen', 'sent', 'needs_review');

REVOKE ALL ON transfers FROM PUBLIC;
GRANT SELECT, INSERT ON transfers TO settle_app;
-- Column-level UPDATE: only what moves as a transfer progresses. Who, how much, to whom never change.
GRANT UPDATE (
  state, state_version, from_block, tx_hash, provider_ref, reported_fee_usd, actual_fee_usd, failure_reason,
  review_flagged_at, sending_at, sent_at, completed_at, updated_at
) ON transfers TO settle_app;

CREATE TABLE transfer_events (
  id          uuid PRIMARY KEY,
  transfer_id uuid NOT NULL REFERENCES transfers (id),
  at          timestamptz NOT NULL,
  from_state  text CHECK (from_state IN (
    'reserved', 'sending', 'send_unknown', 'send_unseen', 'sent', 'completed', 'failed', 'needs_review')),
  to_state    text NOT NULL CHECK (to_state IN (
    'reserved', 'sending', 'send_unknown', 'send_unseen', 'sent', 'completed', 'failed', 'needs_review')),
  event       jsonb NOT NULL
);
CREATE INDEX transfer_events_transfer_idx ON transfer_events (transfer_id, at, id);

-- Append-only, even for the owner (privileges alone do not bind table owners). Same shape as 0017.
CREATE FUNCTION transfer_events_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER transfer_events_append_only
  BEFORE UPDATE OR DELETE ON transfer_events
  FOR EACH ROW EXECUTE FUNCTION transfer_events_append_only();

REVOKE ALL ON transfer_events FROM PUBLIC;
GRANT SELECT, INSERT ON transfer_events TO settle_app;

-- A deposit that credits a send points at it. Set once (a trigger binds the owner too, like 0018).
ALTER TABLE deposits ADD COLUMN transfer_id uuid REFERENCES transfers (id);
CREATE INDEX deposits_transfer_idx ON deposits (transfer_id) WHERE transfer_id IS NOT NULL;
GRANT UPDATE (transfer_id) ON deposits TO settle_app;

CREATE FUNCTION deposits_transfer_id_set_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.transfer_id IS NOT NULL AND NEW.transfer_id IS DISTINCT FROM OLD.transfer_id THEN
    RAISE EXCEPTION 'deposits.transfer_id is set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER deposits_transfer_id_set_once
  BEFORE UPDATE OF transfer_id ON deposits
  FOR EACH ROW EXECUTE FUNCTION deposits_transfer_id_set_once();

-- A receipt for a send has a payer name (the sender's) but no intent, so "no intent <=> no name" no
-- longer holds: an intent still needs a name, a send may have one, and it may be filled once, later.
ALTER TABLE receipts DROP CONSTRAINT receipts_check;
ALTER TABLE receipts ADD CONSTRAINT receipts_intent_needs_payer_name CHECK (intent_id IS NULL OR payer_name IS NOT NULL);
GRANT UPDATE (payer_name) ON receipts TO settle_app;

-- payer_name is set once: a name, once written, is never replaced or cleared (binds the owner too).
CREATE FUNCTION receipts_payer_name_set_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.payer_name IS NOT NULL AND NEW.payer_name IS DISTINCT FROM OLD.payer_name THEN
    RAISE EXCEPTION 'receipts.payer_name is set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER receipts_payer_name_set_once
  BEFORE UPDATE OF payer_name ON receipts
  FOR EACH ROW EXECUTE FUNCTION receipts_payer_name_set_once();
