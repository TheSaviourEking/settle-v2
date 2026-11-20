-- Follow-ups to 0021 for the send worker: Settle-origin deposits, send receipts, bounded chain scans.
-- Runs as the owner. Grants stay column-scoped.

-- A deposit paid from a Settle user's own wallet (only a send moves money between them). Written when the deposit
-- is recorded and never changed by the app role (no UPDATE grant): such a deposit is never a payer's intent and
-- never a cash-out's refund, whether or not its send is known yet.
ALTER TABLE deposits ADD COLUMN from_settle boolean NOT NULL DEFAULT false;

-- A Settle-origin deposit that no send explained was raised to a person once, at this time.
ALTER TABLE deposits ADD COLUMN review_flagged_at timestamptz;
GRANT UPDATE (review_flagged_at) ON deposits TO settle_app;

-- A receipt for a send names the send. Set when the receipt is written; the app role cannot update it, and a
-- trigger binds the owner too (set once, like deposits.transfer_id).
ALTER TABLE receipts ADD COLUMN transfer_id uuid REFERENCES transfers (id);
CREATE UNIQUE INDEX receipts_transfer_idx ON receipts (transfer_id) WHERE transfer_id IS NOT NULL;

CREATE FUNCTION receipts_transfer_id_set_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.transfer_id IS NOT NULL AND NEW.transfer_id IS DISTINCT FROM OLD.transfer_id THEN
    RAISE EXCEPTION 'receipts.transfer_id is set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER receipts_transfer_id_set_once
  BEFORE UPDATE OF transfer_id ON receipts
  FOR EACH ROW EXECUTE FUNCTION receipts_transfer_id_set_once();

-- A receipt names a link through a payer's intent, or through the send that paid the request.
ALTER TABLE receipts DROP CONSTRAINT receipts_check1;
ALTER TABLE receipts ADD CONSTRAINT receipts_link_needs_intent_or_send
  CHECK (link_id IS NULL OR intent_id IS NOT NULL OR transfer_id IS NOT NULL);

-- The D5 evidence scan resumes from here (the last block fully scanned), with an overlap, instead of from_block.
ALTER TABLE transfers ADD COLUMN scan_cursor_block numeric(38, 0) CHECK (scan_cursor_block >= 0);
-- When the transfer entered send_unseen: its late-evidence watch runs 7 days from here.
ALTER TABLE transfers ADD COLUMN unseen_at timestamptz;
GRANT UPDATE (scan_cursor_block, unseen_at) ON transfers TO settle_app;

-- The poll's sweep for Settle-origin deposits that no send has linked.
CREATE INDEX deposits_unexplained_idx ON deposits (created_at)
  WHERE from_settle AND transfer_id IS NULL AND review_flagged_at IS NULL;
