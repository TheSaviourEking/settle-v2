-- Identity: users, contacts, sign-in codes, opaque sessions, signup tickets, rate events.
-- Runs as the owner. Codes and tokens are stored only as hashes. Times are written by the
-- application from its injected clock; column defaults are a fallback only.

CREATE TABLE users (
  id            uuid PRIMARY KEY,
  username      text NOT NULL UNIQUE,
  display_name  text NOT NULL,
  tier          integer NOT NULL DEFAULT 1,
  wallet_status text NOT NULL DEFAULT 'pending' CHECK (wallet_status IN ('pending', 'ready', 'needs_review')),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE contacts (
  kind    text NOT NULL CHECK (kind IN ('email', 'phone')),
  value   text NOT NULL,
  user_id uuid NOT NULL REFERENCES users (id),
  PRIMARY KEY (kind, value)
);
CREATE INDEX contacts_user_id_idx ON contacts (user_id);

CREATE TABLE sign_in_codes (
  id            uuid PRIMARY KEY,
  contact_kind  text NOT NULL CHECK (contact_kind IN ('email', 'phone')),
  contact_value text NOT NULL,
  code_hmac     text NOT NULL,
  expires_at    timestamptz NOT NULL,
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  used_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sign_in_codes_contact_idx ON sign_in_codes (contact_kind, contact_value, created_at DESC, id DESC);

CREATE TABLE sessions (
  id           uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users (id),
  token_sha256 text NOT NULL UNIQUE,
  user_agent   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);

CREATE TABLE signup_tickets (
  token_sha256  text PRIMARY KEY,
  contact_kind  text NOT NULL CHECK (contact_kind IN ('email', 'phone')),
  contact_value text NOT NULL,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz
);

CREATE TABLE rate_events (
  bucket text NOT NULL,
  at     timestamptz NOT NULL
);
CREATE INDEX rate_events_bucket_at_idx ON rate_events (bucket, at);

REVOKE ALL ON users, contacts, sign_in_codes, sessions, signup_tickets, rate_events FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON users, sign_in_codes, sessions, signup_tickets TO settle_app;
GRANT SELECT, INSERT ON contacts, rate_events TO settle_app;
