-- Phase 9 (messages): browser push subscriptions. Runs as the owner. Additive: the previous api and worker never read
-- it, so they can run beside it during a deploy. A subscription belongs to the session that made it: pushes go only
-- while that session is live, and purging the session (retention) takes its subscriptions with it. Times come from the
-- application clock.
CREATE TABLE push_subscriptions (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id),
  session_id uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  -- One row per browser address: registering it again, by anyone, moves it.
  endpoint   text NOT NULL UNIQUE CHECK (length(endpoint) <= 2048),
  p256dh     text NOT NULL CHECK (length(p256dh) <= 128),
  auth       text NOT NULL CHECK (length(auth) <= 64),
  created_at timestamptz NOT NULL
);
CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (user_id, created_at);
CREATE INDEX push_subscriptions_session_idx ON push_subscriptions (session_id);

REVOKE ALL ON push_subscriptions FROM PUBLIC;
-- DELETE: switching push off, a dead address, and the cap. The address itself is never rewritten.
GRANT SELECT, INSERT, DELETE ON push_subscriptions TO settle_app;
GRANT UPDATE (user_id, session_id, p256dh, auth, created_at) ON push_subscriptions TO settle_app;
