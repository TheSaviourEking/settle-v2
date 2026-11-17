-- Transactional outbox. Messages are enqueued in the same transaction as the state change
-- that causes them; workers claim them with leases (src/outbox.ts). Runs as the owner.

CREATE TABLE outbox (
  id           uuid PRIMARY KEY,
  topic        text NOT NULL,
  key          text NOT NULL,
  payload      jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'dead')),
  attempts     integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  leased_until timestamptz,
  leased_by    text,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (topic, key)
);

-- The claim scan: due pending messages, oldest first.
CREATE INDEX outbox_claimable_idx ON outbox (available_at, id) WHERE status = 'pending';

-- Rows are never deleted by the app: done and dead messages are the delivery record.
REVOKE ALL ON outbox FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON outbox TO settle_app;
