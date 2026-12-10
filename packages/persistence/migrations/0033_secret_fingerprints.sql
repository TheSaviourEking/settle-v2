-- Phase 5 final fix wave (M4): the api and the worker must derive the "It wasn't me" link token from the same
-- NOT_ME_TOKEN_SECRET, or every link the worker sends fails at the api. Runs as the owner.

-- One row per shared secret: an HMAC of a fixed label keyed by the secret, never the secret. The first process to
-- start writes it; every later start (api or worker) compares and refuses to start on a mismatch. The app may read
-- and insert, never change or delete: a rotation is an owner step (delete the row, then restart both processes).
CREATE TABLE secret_fingerprints (
  name text PRIMARY KEY,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON secret_fingerprints TO settle_app;
