-- Deposits (one row per observed transfer to a user's address), receipts and chain cursors.
-- Runs as the owner. Amounts are micro-USD, numeric(38,0); raw token amounts are uint256.
-- Deposits and receipts are written once and never updated by the app.

CREATE TABLE deposits (
  id             uuid PRIMARY KEY,
  chain          text NOT NULL CHECK (chain IN ('base', 'ethereum', 'bsc', 'solana')),
  tx_hash        text NOT NULL CHECK (chain = 'solana' OR tx_hash ~ '^0x[0-9a-f]{64}$'),
  log_index      integer NOT NULL CHECK (log_index >= 0),
  user_id        uuid NOT NULL REFERENCES users (id),
  to_address     text NOT NULL CHECK (chain = 'solana' OR to_address = lower(to_address)),
  token_contract text NOT NULL,
  asset          text CHECK (asset IN ('USDC', 'USDT')),
  raw_amount     numeric(78, 0) NOT NULL CHECK (raw_amount >= 0),
  amount         numeric(38, 0) CHECK (amount >= 0),
  status         text NOT NULL CHECK (status IN ('credited', 'unsupported')),
  -- A credited deposit cannot commit without its journal entry (checked at commit, because the
  -- row is inserted first: it is the exactly-once gate).
  entry_key      text REFERENCES journal_entries (idempotency_key) DEFERRABLE INITIALLY DEFERRED,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain, tx_hash, log_index),
  -- Target of the receipts FK below.
  UNIQUE (id, user_id, status, amount),
  CHECK ((status = 'credited') = (entry_key IS NOT NULL)),
  CHECK (status <> 'credited' OR (asset IS NOT NULL AND amount > 0)),
  CHECK (entry_key IS NULL OR entry_key = 'deposit:' || chain || ':' || tx_hash || ':' || log_index)
);
CREATE INDEX deposits_user_id_idx ON deposits (user_id, created_at DESC);

CREATE TABLE receipts (
  id         uuid PRIMARY KEY,
  serial     text NOT NULL UNIQUE CHECK (serial ~ '^STL-[0-9A-HJKMNP-TV-Z]{4}-[0-9]{4}$'),
  deposit_id uuid NOT NULL UNIQUE,
  user_id    uuid NOT NULL REFERENCES users (id),
  link_id    uuid REFERENCES payment_links (id),
  -- An intent is matched by at most one deposit.
  intent_id  uuid UNIQUE REFERENCES payer_intents (id),
  payer_name text,
  amount     numeric(38, 0) NOT NULL CHECK (amount > 0),
  -- Always 'credited': with the FK below, a receipt exists only for a credited deposit, of that
  -- deposit's user and amount.
  deposit_status text NOT NULL DEFAULT 'credited' CHECK (deposit_status = 'credited'),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (deposit_id, user_id, deposit_status, amount) REFERENCES deposits (id, user_id, status, amount),
  CHECK ((intent_id IS NULL) = (payer_name IS NULL)),
  CHECK (link_id IS NULL OR intent_id IS NOT NULL)
);
CREATE INDEX receipts_user_id_idx ON receipts (user_id, created_at DESC, id DESC);

-- Per-chain poll cursor: every transfer up to and including `block` has been hinted.
CREATE TABLE chain_cursors (
  chain      text PRIMARY KEY CHECK (chain IN ('base', 'ethereum', 'bsc', 'solana')),
  block      bigint NOT NULL CHECK (block >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The cursor never moves backwards, whatever the caller does.
CREATE FUNCTION chain_cursor_monotonic() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.block < OLD.block THEN
    RAISE EXCEPTION 'chain cursor % cannot move backwards (% -> %)', OLD.chain, OLD.block, NEW.block
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER chain_cursors_monotonic
  BEFORE UPDATE ON chain_cursors
  FOR EACH ROW EXECUTE FUNCTION chain_cursor_monotonic();

REVOKE ALL ON deposits, receipts, chain_cursors FROM PUBLIC;
GRANT SELECT, INSERT ON deposits, receipts, chain_cursors TO settle_app;
-- Column-level UPDATE: only the cursor moves. Deposits and receipts are never updated.
GRANT UPDATE (block, updated_at) ON chain_cursors TO settle_app;
