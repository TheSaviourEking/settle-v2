-- A send that failed must not use up a person's code allowance (an outage must not lock them out).
-- The app role may mark an event refunded; it still cannot delete the trail.
ALTER TABLE rate_events ADD COLUMN refunded_at timestamptz;
GRANT UPDATE (refunded_at) ON rate_events TO settle_app;
