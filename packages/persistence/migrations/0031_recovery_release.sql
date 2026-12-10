-- Phase 5, Task 9 fix round 2: after "It wasn't me", self-service recovery is held for 30 days; ops can release
-- a held attempt it has checked with the owner. Runs as the owner.

-- When ops released a held attempt (`ops unfreeze --release-recoveries`): the post-press hold no longer applies to
-- it. No grant to settle_app: only the owner (the ops CLI) sets it, so the app can never release an attempt itself.
ALTER TABLE recovery_attempts ADD COLUMN released_at timestamptz;

-- A user's recoveries still under way: "It wasn't me" ends them, and ops unfreeze lists and ends the held ones.
CREATE INDEX recovery_attempts_open_by_user_idx ON recovery_attempts (user_id)
  WHERE step IN ('identity', 'contact', 'verify', 'awaiting_review');
