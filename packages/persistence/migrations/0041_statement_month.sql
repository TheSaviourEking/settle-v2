-- Phase 9 (messages): the monthly statement. Additive.

-- The statement loop asks whose money an entry of one month changed: without this it reads the whole journal once a
-- minute while it is queueing.
CREATE INDEX journal_entries_created_at_idx ON journal_entries (created_at);
