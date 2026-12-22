-- Phase 9 (messages): the notification switches. Runs as the owner. Additive: the previous api and worker never read
-- it, so they can run beside it during a deploy. No row means the column defaults. Money and security messages have no
-- column: they cannot be turned off. Times come from the application clock.
CREATE TABLE notification_prefs (
  user_id      uuid PRIMARY KEY REFERENCES users (id),
  requests     boolean NOT NULL DEFAULT true,
  limits       boolean NOT NULL DEFAULT true,
  statement    boolean NOT NULL DEFAULT true,
  hide_amounts boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL
);

REVOKE ALL ON notification_prefs FROM PUBLIC;
-- No DELETE, and whose row it is never changes.
GRANT SELECT, INSERT ON notification_prefs TO settle_app;
GRANT UPDATE (requests, limits, statement, hide_amounts, updated_at) ON notification_prefs TO settle_app;
