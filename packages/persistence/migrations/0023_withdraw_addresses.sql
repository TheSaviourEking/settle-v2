-- Saved withdrawal addresses (P4 D10): screened when added, confirmed with a step-up code, and usable only after
-- a cooling-off period. Runs as the owner. Times come from the application clock.

CREATE TABLE withdraw_addresses (
  id           uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users (id),
  -- Base USDC is the transfer port's one asset.
  chain        text NOT NULL CHECK (chain = 'base'),
  -- Stored lowercased: compared and matched that way (a checksum is validated on input only).
  address      text NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  label        text CHECK (label IS NULL OR char_length(label) <= 40),
  state        text NOT NULL CHECK (state IN ('pending', 'active', 'removed')),
  -- Added + withdrawCoolingOffSeconds. Nothing can be sent to it before then.
  usable_from  timestamptz,
  screened_at  timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  removed_at   timestamptz,
  CHECK (state <> 'active' OR (usable_from IS NOT NULL AND activated_at IS NOT NULL)),
  CHECK (state <> 'removed' OR removed_at IS NOT NULL),
  -- The target of the owner-bound foreign keys below.
  UNIQUE (user_id, id)
);
-- One live row per user and address. A removed address may be added again: a new row, a new cooling-off.
CREATE UNIQUE INDEX withdraw_addresses_live_idx ON withdraw_addresses (user_id, chain, address) WHERE state <> 'removed';
CREATE INDEX withdraw_addresses_user_idx ON withdraw_addresses (user_id, created_at);

REVOKE ALL ON withdraw_addresses FROM PUBLIC;
GRANT SELECT, INSERT ON withdraw_addresses TO settle_app;
-- Who, which address and the label never change.
GRANT UPDATE (state, usable_from, screened_at, activated_at, removed_at) ON withdraw_addresses TO settle_app;

-- States only move forward: pending -> active -> removed, or pending -> removed. Binds the owner too.
CREATE FUNCTION withdraw_addresses_state_forward() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.state = 'removed' AND NEW.state <> 'removed' THEN
    RAISE EXCEPTION 'withdraw_addresses: removed is final' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state = 'active' AND NEW.state = 'pending' THEN
    RAISE EXCEPTION 'withdraw_addresses: an active address never goes back to pending' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER withdraw_addresses_state_forward
  BEFORE UPDATE OF state ON withdraw_addresses
  FOR EACH ROW EXECUTE FUNCTION withdraw_addresses_state_forward();

-- 0021 left these as plain ids until this table existed. Owner-bound: a quote or transfer can only name an address
-- of its own user. MATCH SIMPLE: a send (withdraw_address_id NULL) is not checked.
ALTER TABLE transfer_quotes
  ADD CONSTRAINT transfer_quotes_withdraw_address_fk FOREIGN KEY (user_id, withdraw_address_id) REFERENCES withdraw_addresses (user_id, id);
ALTER TABLE transfers
  ADD CONSTRAINT transfers_withdraw_address_fk FOREIGN KEY (user_id, withdraw_address_id) REFERENCES withdraw_addresses (user_id, id);

-- "Is this a Settle user's address?" compares case-insensitively across every chain.
CREATE INDEX wallet_addresses_lower_address_idx ON wallet_addresses (lower(address));
