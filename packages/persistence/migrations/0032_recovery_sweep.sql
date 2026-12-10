-- Phase 5 final fix wave (M1, deferred item 199): the recovery sweep must not be starved. Runs as the owner.

-- When the sweep may next try this attempt: null (now) until a completion throws, then a little later, so an attempt
-- whose completion always fails takes a sweep slot only once in a while and never holds one for good. The worker
-- (the app role) sets it; nothing else reads it.
ALTER TABLE recovery_attempts ADD COLUMN IF NOT EXISTS sweep_after timestamptz;
GRANT UPDATE (sweep_after) ON recovery_attempts TO settle_app;

-- The sweep reads attempts at awaiting_review: oldest first.
CREATE INDEX IF NOT EXISTS recovery_attempts_awaiting_idx ON recovery_attempts (created_at, id) WHERE step = 'awaiting_review';
