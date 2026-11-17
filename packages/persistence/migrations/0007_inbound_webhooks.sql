-- Every authenticated inbound webhook, stored exactly as received (raw bytes), before any parsing.
-- Runs as the owner. Append-only for the app: SELECT and INSERT, never UPDATE or DELETE.
-- body_sha256 is unique: a replayed body is stored once (INSERT ... ON CONFLICT DO NOTHING).

CREATE TABLE inbound_webhooks (
  id          uuid PRIMARY KEY,
  source      text NOT NULL CHECK (source <> ''),
  raw         bytea NOT NULL,
  -- The provider's signature header as received; NULL for sources authenticated by a shared secret
  -- (the secret itself is never stored).
  signature   text,
  body_sha256 text NOT NULL UNIQUE CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  received_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON inbound_webhooks FROM PUBLIC;
GRANT SELECT, INSERT ON inbound_webhooks TO settle_app;
