-- Phase 9 (messages): the new-device sign-in notice. Runs as the owner. Additive: the previous api never writes these,
-- so it can run beside this one during a deploy. Times come from the application clock.

-- The browsers an account has signed in on, by the sha256 of the browser's own random cookie. Per person: one browser
-- used by two people is new for each. A row is never deleted by the app: `forgotten_at` is set when its owner says a
-- sign-in from it (or a contact change) wasn't them. A forgotten browser counts as new, and signing in again clears it.
CREATE TABLE user_devices (
  user_id       uuid NOT NULL REFERENCES users (id),
  device_sha256 text NOT NULL CHECK (length(device_sha256) = 64),
  first_seen_at timestamptz NOT NULL,
  forgotten_at  timestamptz,
  PRIMARY KEY (user_id, device_sha256)
);
REVOKE ALL ON user_devices FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (forgotten_at) ON user_devices TO settle_app;

-- `device_sha256`: the browser that made the session, so "it wasn't me" can end that browser's sign-ins and forget it.
-- `not_me_sha256`: set on a session that is announced, the hash of the token in that notice's link. Both are written
-- with the row, so the app's update grant on sessions (`revoked_at`, migration 0004) is unchanged.
ALTER TABLE sessions
  ADD COLUMN device_sha256 text CHECK (length(device_sha256) = 64),
  ADD COLUMN not_me_sha256 text UNIQUE;
