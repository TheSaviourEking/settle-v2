-- Payment links and payer intents. Runs as the owner. Amounts are micro-USD, numeric(38,0).
-- The default link (settleme.cash/<username>) is not stored: only links with an amount, note or
-- expiry have rows.

CREATE TABLE payment_links (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id),
  slug       text NOT NULL CHECK (slug ~ '^[a-z0-9]{8}$'),
  amount     numeric(38, 0) CHECK (amount IS NULL OR amount >= 1000000),
  note       text CHECK (note IS NULL OR char_length(note) <= 80),
  expires_at timestamptz,
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, slug)
);
CREATE INDEX payment_links_user_id_idx ON payment_links (user_id, created_at DESC, id DESC);

CREATE TABLE payer_intents (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id),
  link_id    uuid REFERENCES payment_links (id),
  payer_name text NOT NULL CHECK (char_length(payer_name) BETWEEN 1 AND 60),
  note       text CHECK (note IS NULL OR char_length(note) <= 80),
  amount     numeric(38, 0) NOT NULL CHECK (amount >= 1000000),
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'matched', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX payer_intents_open_idx ON payer_intents (user_id, amount, created_at) WHERE status = 'open';

REVOKE ALL ON payment_links, payer_intents FROM PUBLIC;
GRANT SELECT, INSERT ON payment_links, payer_intents TO settle_app;
-- Column-level UPDATE: a link can only change status; an intent only status (matching, expiry).
GRANT UPDATE (status) ON payment_links TO settle_app;
GRANT UPDATE (status) ON payer_intents TO settle_app;
