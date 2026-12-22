-- Phase 9 (messages): the new-device sign-in notice. Runs as the owner. Additive: the previous api never writes these,
-- so it can run beside this one during a deploy. Times come from the application clock.

-- The browsers an account has signed in on, by the sha256 of the browser's own random cookie. Per person: one browser
-- used by two people is new for each. A row goes only when its owner says that sign-in wasn't them.
CREATE TABLE user_devices (
  user_id       uuid NOT NULL REFERENCES users (id),
  device_sha256 text NOT NULL CHECK (length(device_sha256) = 64),
  first_seen_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, device_sha256)
);
REVOKE ALL ON user_devices FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON user_devices TO settle_app;

-- `device_sha256`: the browser that made the session, so "it wasn't me" can forget it. `not_me_sha256`: set on a
-- session that was announced, the hash of the token in that notice's link.
ALTER TABLE sessions
  ADD COLUMN device_sha256 text,
  ADD COLUMN not_me_sha256 text UNIQUE;
-- The app updates a session's `revoked_at` only (migration 0004); the notice's hash is written after the insert.
GRANT UPDATE (not_me_sha256) ON sessions TO settle_app;
