-- Worker heartbeats (read by the api's readiness probe) and data retention.
-- Runs as the owner. Times are written by the application from its injected clock.

CREATE TABLE worker_heartbeats (
  name text PRIMARY KEY,
  at   timestamptz NOT NULL
);

REVOKE ALL ON worker_heartbeats FROM PUBLIC;
GRANT SELECT, INSERT ON worker_heartbeats TO settle_app;
GRANT UPDATE (at) ON worker_heartbeats TO settle_app;

-- Retention: exactly these three tables may be deleted from by the app role. The ledger, outbox,
-- deposit and webhook tables stay append-only / untouched.
GRANT DELETE ON rate_events, sign_in_codes, sessions TO settle_app;
