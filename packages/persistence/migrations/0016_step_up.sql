-- Step-up codes (a fresh one-time code before money leaves) and the money-out lock.
-- Runs as the owner. Codes are stored only as an HMAC bound to user, purpose and subject; times come
-- from the application clock.

CREATE TABLE step_up_codes (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id),
  purpose    text NOT NULL CHECK (purpose IN ('cash_out')),
  -- Opaque to this table: the caller binds the code to one thing (the cash-out quote id).
  subject_id text NOT NULL,
  code_hmac  text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts   integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX step_up_codes_subject_idx ON step_up_codes (user_id, purpose, subject_id, created_at DESC, id DESC);

REVOKE ALL ON step_up_codes FROM PUBLIC;
GRANT SELECT, INSERT ON step_up_codes TO settle_app;
GRANT UPDATE (attempts, used_at) ON step_up_codes TO settle_app;
-- Retention (the worker purges expired rows, like sign_in_codes).
GRANT DELETE ON step_up_codes TO settle_app;

-- While in the future, no cash-out may start for this user. Written by the owner/ops for now;
-- the app role only reads it (no UPDATE grant here).
ALTER TABLE users ADD COLUMN money_out_locked_until timestamptz;
