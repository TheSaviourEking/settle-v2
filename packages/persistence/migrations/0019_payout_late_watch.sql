-- Task 11: the late funding watch. A payout released because its funding was never seen on chain, or
-- because its transfer was refused, keeps its deposit address watched for 7 days; this is where the next
-- scan starts (rescanned with a confirmations overlap), so a scan never re-reads the whole range from
-- funding_from_block.
ALTER TABLE payouts ADD COLUMN late_scan_from_block numeric(38, 0) CHECK (late_scan_from_block >= 0);
GRANT UPDATE (late_scan_from_block) ON payouts TO settle_app;

-- The watch's sweep: released payouts whose funding was never seen, or whose transfer was refused (a
-- refusal can be wrong), by when they failed.
CREATE INDEX payouts_late_watch_idx ON payouts (updated_at, id)
  WHERE state = 'failed' AND (failure_reason = 'funding_unseen' OR starts_with(failure_reason, 'transfer_rejected:'));
-- A refund that landed before its payout was known to be coming back: the user's unlinked deposits.
CREATE INDEX deposits_unlinked_idx ON deposits (user_id, created_at) WHERE payout_id IS NULL;
-- The slow-notice sweep: open payouts nobody has been told about yet.
CREATE INDEX payouts_slow_idx ON payouts (created_at, id)
  WHERE slow_notified_at IS NULL AND state NOT IN ('completed', 'failed', 'returned', 'needs_review', 'returning');
