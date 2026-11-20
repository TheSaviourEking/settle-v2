-- Requests addressed to a Settle user (P4 D8) and the trust profile's privacy switches (P4 D9). Runs as the owner.

ALTER TABLE payment_links
  ADD COLUMN requested_from uuid REFERENCES users (id),
  ADD COLUMN dismissed_at timestamptz;
-- A request is for a stated amount, and never to yourself.
ALTER TABLE payment_links
  ADD CONSTRAINT payment_links_request_has_amount CHECK (requested_from IS NULL OR amount IS NOT NULL),
  ADD CONSTRAINT payment_links_request_not_self CHECK (requested_from IS NULL OR requested_from <> user_id);
CREATE INDEX payment_links_requested_from_idx ON payment_links (requested_from, created_at DESC, id DESC) WHERE requested_from IS NOT NULL;

-- Who a request is for never changes after it is made; the requested user may only hide it.
GRANT UPDATE (dismissed_at) ON payment_links TO settle_app;

ALTER TABLE users
  ADD COLUMN show_member_since boolean NOT NULL DEFAULT true,
  ADD COLUMN show_payments_received boolean NOT NULL DEFAULT true;
GRANT UPDATE (show_member_since, show_payments_received) ON users TO settle_app;
